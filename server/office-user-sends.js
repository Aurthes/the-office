"use strict";
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const fail = (message, code = 'USER_SEND_NOT_SAVED') => Object.assign(new Error(message), { code });
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const { sourceOf } = require('./office-reply-context');
const recoveryRow = row => row.state !== 'confirmed' && !row.discardedAt;
const RECENT_LIMIT = 10, RECENT_TTL = 15 * 60 * 1000;
// One bounded, flushed atomic journal. Unconfirmed payloads are never evicted.
class OfficeUserSends {
  constructor(directory, { changed = () => {}, generation = () => null, maxBytes = 8 * 1024 * 1024, maxPending = 512, maxReceipts = 2048 } = {}) {
    this.file = path.join(directory, 'user-sends.json'); this.changed = changed; this.generation = generation;
    this.maxBytes = maxBytes; this.maxPending = maxPending; this.maxReceipts = maxReceipts;
    this.data = { version: 1, revision: 0, rows: [] };
    try { if (fs.existsSync(this.file)) { if (fs.statSync(this.file).size > maxBytes) throw new Error('Journal exceeds its bound'); const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (d.version !== 1 || !Number.isSafeInteger(d.revision) || d.revision < 0 || !Array.isArray(d.rows) || d.rows.some(r => typeof r.id !== 'string' || typeof r.threadId !== 'string' || !/^[a-f0-9]{64}$/.test(r.hash || '') || !['saved','dispatching','accepted','unknown','confirmed','skipped','discarded'].includes(r.state) || (r.state === 'discarded' || r.discardedAt !== undefined ? !['discarded','confirmed'].includes(r.state) || !Number.isFinite(r.discardedAt) || r.discardedAt <= 0 || r.payload !== undefined : false) || (recoveryRow(r) && (!r.payload || typeof r.payload.message !== 'string' || !Array.isArray(r.payload.attachments) || !Array.isArray(r.payload.references))))) throw new Error('Invalid user send journal'); this.data = d; } }
    catch { this.unavailable = true; }
    if (!this.unavailable) this.expireRecent();
  }
  // A short view of original inputs, independent of the never-evicted recovery rows.
  // Array order is the existing native dispatch order; no cross-channel sequence is invented.
  retainedInputs(inputs, now = Date.now()) {
    const counts = new Map();
    return inputs.filter(input => now - input.retainedAt < RECENT_TTL).reverse().filter(input => {
      const count = (counts.get(input.threadId) || 0) + 1; counts.set(input.threadId, count);
      return count <= RECENT_LIMIT;
    }).reverse();
  }
  scheduleRecent() {
    clearTimeout(this.recentTimer);
    const next = Math.min(...(this.data.recentInputs || []).map(input => input.retainedAt + RECENT_TTL));
    if (Number.isFinite(next)) {
      this.recentTimer = setTimeout(() => this.expireRecent(), Math.max(1, next - Date.now()));
      this.recentTimer.unref?.();
    }
  }
  expireRecent() {
    const recent = this.data.recentInputs || [];
    if (this.retainedInputs(recent).length !== recent.length) { this.safeCommit(this.data.rows); return; }
    this.scheduleRecent();
  }
  recent(threadId) { return structuredClone(this.retainedInputs(this.data.recentInputs || []).filter(input => input.threadId === threadId)); }
  remember(threadId, dispatchId, inputs, { epoch, nativeThreadId } = {}) {
    const recent = this.data.recentInputs || [];
    const previous = this.data.inputCoverage?.[threadId];
    if (previous?.dispatchId === dispatchId) return;
    let ordinal = previous?.ordinal || 0;
    // Retries keep the original receipt and retention window.
    const added = inputs.filter(input => !recent.some(old => old.threadId === threadId && old.sourceKind === input.sourceKind && old.uid === input.uid))
      .map(input => ({ ...structuredClone(input), threadId, dispatchId, epoch, nativeThreadId: nativeThreadId || null, retainedAt: Date.now(), ordinal: ++ordinal }));
    if (added.length) this.commit(this.data.rows, undefined, [...recent, ...added], {
      ...this.data.inputCoverage, [threadId]: { ordinal, dispatchId, epoch, nativeThreadId: nativeThreadId || null },
    });
  }
  // Metadata only: uncached control/voice inputs make an earlier suffix incomplete.
  // This is employee-local dispatch coverage, not a cross-channel arrival sequencer.
  gap(threadId, dispatchId, { epoch, nativeThreadId } = {}) {
    const previous = this.data.inputCoverage?.[threadId];
    if (previous?.dispatchId === dispatchId) return;
    this.commit(this.data.rows, undefined, undefined, { ...this.data.inputCoverage,
      [threadId]: { ordinal: (previous?.ordinal || 0) + 1, dispatchId, epoch, nativeThreadId: nativeThreadId || null },
    });
  }
  acknowledgeInput(threadId, dispatchId, turnId, nativeThreadId) {
    const recent = this.data.recentInputs || [];
    if (!recent.some(input => input.threadId === threadId && input.dispatchId === dispatchId)) return;
    const coverage = this.data.inputCoverage || {}, previous = coverage[threadId];
    this.commit(this.data.rows, undefined, recent.map(input => input.threadId === threadId && input.dispatchId === dispatchId
      ? { ...input, turnId, nativeThreadId: input.nativeThreadId || nativeThreadId } : input),
    previous?.dispatchId === dispatchId ? { ...coverage, [threadId]: { ...previous, nativeThreadId: previous.nativeThreadId || nativeThreadId } } : coverage);
  }
  suffix(threadId, uid, { epoch, nativeThreadId } = {}) {
    if (this.unavailable) throw fail('Message buffer storage needs recovery.', 'SESSION_REFRESH_INVALID');
    const inputs = this.recent(threadId), matching = inputs.filter(input => input.uid === uid);
    if (matching.length !== 1) throw fail('Starting UID is missing, expired, evicted or ambiguous in the message buffer. Nothing was refreshed.', 'SESSION_REFRESH_INVALID');
    const selected = inputs.slice(inputs.findIndex(input => input === matching[0]));
    const coverage = this.data.inputCoverage?.[threadId];
    if (!coverage || selected.some((input, index) => !input.turnId || !Number.isSafeInteger(input.ordinal) || input.ordinal !== selected[0].ordinal + index
      || input.epoch !== epoch || input.nativeThreadId !== nativeThreadId)
      || selected.at(-1)?.ordinal !== coverage.ordinal || coverage.epoch !== epoch || coverage.nativeThreadId !== nativeThreadId) {
      throw fail('The complete message range cannot be verified in the buffer. Nothing was refreshed; no history fallback was used.', 'SESSION_REFRESH_INVALID');
    }
    return selected;
  }
  consume(threadId, selected) {
    if (!selected.length) return;
    const ordinals = new Set(selected.map(input => input.ordinal));
    this.commit(this.data.rows, undefined, (this.data.recentInputs || []).filter(input => input.threadId !== threadId || !ordinals.has(input.ordinal)));
  }
  close() { clearTimeout(this.recentTimer); }
  candidate(rows, recentInputs = this.data.recentInputs || [], inputCoverage = this.data.inputCoverage || {}) {
    if (this.unavailable) throw fail('Message was not saved: user message storage needs recovery. Keep your draft.');
    const receipts = rows.filter(r => r.state === 'confirmed' && !r.discardedAt);
    const keep = new Set(receipts.slice(-this.maxReceipts).map(r => r.id));
    rows = rows.filter(r => r.state !== 'confirmed' || r.discardedAt || keep.has(r.id));
    const next = { version: 1, revision: this.data.revision + 1, rows, recentInputs: this.retainedInputs(recentInputs), inputCoverage };
    let bytes = JSON.stringify(next);
    // Only the disposable short view yields space. Recovery rows and receipts keep their existing rules.
    while (next.recentInputs.length && Buffer.byteLength(bytes) > this.maxBytes) { next.recentInputs.shift(); bytes = JSON.stringify(next); }
    if (rows.filter(recoveryRow).length > this.maxPending || Buffer.byteLength(bytes) > this.maxBytes) throw fail('Message was not saved: saved-message capacity is full. Keep your draft and recover earlier messages.');
    return { next, bytes };
  }
  commit(rows, threadId, recentInputs, inputCoverage, change) {
    const { next, bytes } = this.candidate(rows, recentInputs, inputCoverage);
    const temp = this.file + '.tmp';
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 }); fs.writeFileSync(temp, bytes, { mode: 0o600, flush: true }); fs.renameSync(temp, this.file); }
    catch { try { fs.rmSync(temp, { force: true }); } catch {} throw fail('Message was not saved: writing user message storage failed. Keep your draft.'); }
    this.data = next; this.scheduleRecent(); this.notify(threadId, change);
  }
  notify(id, change) { try { this.changed(id, change); } catch { /* Durability must not depend on UI notifications. */ } }
  get(threadId, id) { const row = this.data.rows.find(r => r.id === id); if (row && row.threadId !== threadId) throw fail('Send request ID belongs to another session', 'USER_SEND_CONFLICT'); return row; }
  pending(threadId) { return this.data.rows.filter(r => r.threadId === threadId && recoveryRow(r) && r.state !== 'skipped' && !r.replacedBy); }
  blocked(threadId) { return this.unavailable || this.pending(threadId).length > 0; }
  needsReview(row) { return row.generation !== this.generation() || row.state === 'unknown' || Boolean(row.ended || row.historyChanged || row.queuePaused || row.dismissedAt); }
  reviewPending(threadId, exceptId) { return this.pending(threadId).filter(r => r.id !== exceptId && !r.dismissedAt && this.needsReview(r)); }
  dismiss(threadId, id) {
    const row = this.get(threadId, id);
    if (row?.state === 'confirmed' || row?.dismissedAt) return this.summary(threadId);
    if (!this.reviewPending(threadId).includes(row)) throw fail('This input no longer needs review.', 'INVALID_PARAMS');
    // Keep the receipt and automatic-dispatch safeguards. Only acknowledge the
    // review warning for future human sends.
    this.update(threadId, id, { dismissedAt: Date.now() });
    return this.summary(threadId);
  }
  canDiscard(row) {
    return Boolean(row?.payload && recoveryRow(row) && !row.queuedFor &&
      (row.state === 'saved' || row.state === 'unknown' || row.state === 'skipped' || this.needsReview(row)));
  }
  discard(threadId, id) {
    const row = this.get(threadId, id);
    if (row?.discardedAt) return this.summary(threadId);
    if (!this.canDiscard(row)) throw fail('This saved input is not eligible for discard.', 'INVALID_PARAMS');
    const tombstone = { ...row, state: 'discarded', discardedAt: Date.now() };
    delete tombstone.payload;
    // Free the recoverable copy, including its short refresh buffer entry, but
    // keep the hash, native binding and IDs. Coverage is not renumbered.
    const recent = (this.data.recentInputs || []).filter(input => input.threadId !== threadId || input.dispatchId !== id);
    this.commit(this.data.rows.map(value => value === row ? tombstone : value), threadId, recent, undefined, "discard");
    return this.summary(threadId);
  }
  summary(threadId) { return { dismissedCount: this.pending(threadId).filter(row => row.dismissedAt).length, reviewCount: this.reviewPending(threadId).length, version: this.data.revision, queuedCount: this.pending(threadId).filter(row => row.queuedFor && row.state === 'saved' && !row.dispatchedAt && !this.needsReview(row)).length, count: this.pending(threadId).length, retained: this.data.rows.filter(r => r.threadId === threadId && recoveryRow(r)).length, unavailable: Boolean(this.unavailable) }; }
  check(threadId, id, payload) {
    if (this.unavailable) throw fail('Message was not saved: user message storage needs recovery. Keep your draft.');
    if (typeof id !== 'string' || !id || id.length > 100) throw fail('Missing user send request ID');
    if (Buffer.byteLength(JSON.stringify(payload)) > 128 * 1024) throw fail('Message was not saved: recovery payload exceeds 128 KiB. Keep your draft.');
    const r = this.get(threadId, id); if (r && r.hash !== digest(payload)) throw fail('Send request ID has different content', 'USER_SEND_CONFLICT'); return r;
  }
  preflight(threadId, id, payload, { epoch, nativeThreadId, acknowledgeUnconfirmed, recoveryOf } = {}) {
    if (this.unavailable) throw fail('Message was not saved: user message storage needs recovery. Keep your draft.');
    const previous = this.check(threadId, id, payload); if (previous) { if ((previous.recoveryOf || null) !== (recoveryOf || null)) throw fail('Send request ID has a different recovery intent', 'USER_SEND_CONFLICT'); return { row: previous, created: false }; }
    if (this.reviewPending(threadId).length && !acknowledgeUnconfirmed && !recoveryOf) throw fail('Earlier input is not confirmed in history. Review saved messages or explicitly acknowledge sending new input.', 'USER_INPUT_UNCONFIRMED');
    const origin = recoveryOf && this.get(threadId, recoveryOf);
    if (recoveryOf && (!origin || origin.state === 'confirmed' || origin.discardedAt || origin.replacedBy || origin.hash !== digest(payload))) throw fail('The original recovery item changed. Reload saved messages.', 'USER_SEND_CONFLICT');
    const row = { id, threadId, nativeThreadId: nativeThreadId || null, epoch, hash: digest(payload), payload: structuredClone(payload), state: 'saved', createdAt: Date.now(), generation: this.generation(), ...(origin ? { recoveryOf } : {}) };
    const rows = [...this.data.rows.map(r => r === origin ? { ...r, replacedBy: id } : r), row];
    this.candidate(rows);
    return { row, rows, created: true };
  }
  admit(threadId, id, payload, options) {
    const prepared = this.preflight(threadId, id, payload, options);
    if (prepared.created) this.commit(prepared.rows, threadId);
    return { row: prepared.row, created: prepared.created };
  }
  queue(threadId, id, payload, queuedFor, options) {
    const prepared = this.preflight(threadId, id, payload, options);
    if (!prepared.created) {
      if (prepared.row.queuedFor && prepared.row.queuedFor !== queuedFor) throw fail('Input belongs to another continuation operation', 'USER_SEND_CONFLICT');
      return this.receipt(prepared.row);
    }
    const queued = { ...prepared.row, queuedFor };
    this.commit(prepared.rows.map(row => row === prepared.row ? queued : row), threadId);
    return this.receipt(this.get(threadId, id));
  }
  queued(threadId, queuedFor) {
    return this.data.rows.filter(row => row.threadId === threadId && row.queuedFor === queuedFor && !row.queuePaused && row.state === 'saved' && !row.dispatchedAt && !this.needsReview(row));
  }
  pauseQueued(threadId, queuedFor) {
    const queued = new Set(this.queued(threadId, queuedFor));
    if (queued.size) this.commit(this.data.rows.map(row => queued.has(row) ? { ...row, queuePaused: true } : row), threadId);
  }
  bindQueued(threadId, id, queuedFor, { epoch, nativeThreadId } = {}) {
    const row = this.get(threadId, id);
    if (!row || row.queuedFor !== queuedFor || row.queuePaused || row.state !== 'saved' || row.dispatchedAt || this.needsReview(row)) throw fail('Queued input is no longer available for automatic continuation. Inspect its receipt.', 'USER_INPUT_UNCONFIRMED');
    this.commit(this.data.rows.map(value => value === row ? { ...value, epoch, nativeThreadId } : value), threadId);
  }
  update(threadId, id, patch) { const r = this.get(threadId, id); if (!r || !recoveryRow(r) || r.state === 'skipped') return; this.commit(this.data.rows.map(row => row === r ? { ...row, ...patch } : row), threadId); }
  dispatch(threadId, id, turnId, nativeThreadId) { this.update(threadId, id, { state: 'dispatching', turnId: turnId || null, nativeThreadId: nativeThreadId || null, generation: this.generation(), dispatchedAt: Date.now() }); }
  accepted(threadId, id, result, nativeThreadId) { this.update(threadId, id, { state: (this.get(threadId,id)?.ended || this.get(threadId,id)?.state === 'unknown') ? 'unknown' : 'accepted', result, turnId: result.turnId, nativeThreadId: nativeThreadId || null, acceptedAt: Date.now() }); }
  unknown(threadId, id) { this.update(threadId, id, { state: 'unknown' }); }
  receipt(r) { if (r?.discardedAt) throw fail('The saved copy was discarded. Nothing was resent.', 'USER_SEND_CONFLICT'); if (!r) throw fail('Saved-message receipt is outside its retained window. Verify history; nothing was resent.', 'USER_SEND_CONFLICT'); if (r.state === 'skipped') return { status: 'confirmed', journalId: r.recoveryOf, recoverySkipped: true }; if (r.queuedFor && r.state === 'saved' && !r.dispatchedAt && (r.queuePaused || !this.needsReview(r))) return { status: 'queued', journalId: r.id, operationId: r.queuedFor, ...(r.queuePaused ? { paused: true } : {}) }; return (r.state === 'confirmed' || r.state === 'accepted' && r.generation === this.generation()) && r.result || (r.state === 'confirmed' ? { status: 'started', turnId: r.turnId } : { status: 'saved', journalId: r.id, delivery: r.state }); }
  skipRecovery(threadId, id, originalId) {
    const row = this.get(threadId,id), original = this.get(threadId,originalId);
    if (!row || row.recoveryOf !== originalId || original?.state !== 'confirmed' || row.dispatchedAt) throw fail('Recovery identity changed; no new dispatch was confirmed.', 'USER_SEND_CONFLICT');
    this.commit(this.data.rows.map(r => r === row ? { ...r, state: 'skipped' } : r), threadId);
    return this.receipt(this.get(threadId,id));
  }
  observe(threadId, items, epoch, nativeThreadId) {
    const exact = new Map(items.filter(i => i.role === 'user' && typeof i.clientId === 'string' && i.clientId && i.turnId).map(i => [i.clientId, i])); let changed = false;
    const rows = this.data.rows.map(r => { const i = exact.get(r.id); if (r.threadId !== threadId || r.state === 'confirmed' || !i || r.epoch !== epoch || (r.nativeThreadId && r.nativeThreadId !== nativeThreadId) || (r.turnId && r.turnId !== i.turnId)) return r;
      changed = true; const next = { ...r, state: 'confirmed', turnId: i.turnId, confirmedAt: Date.now() }; delete next.payload; return next; });
    const recent = (this.data.recentInputs || []).map(input => {
      const item = exact.get(input.dispatchId);
      if (input.threadId !== threadId || input.epoch !== epoch || !item || typeof item.id !== 'string' || typeof item.content !== 'string'
        || input.nativeThreadId && input.nativeThreadId !== nativeThreadId || input.turnId && input.turnId !== item.turnId) return input;
      const source = sourceOf(threadId, item);
      const next = { ...input, turnId: item.turnId, nativeThreadId: input.nativeThreadId || nativeThreadId, ...(source ? { source } : {}) };
      if (JSON.stringify(next) === JSON.stringify(input)) return input;
      changed = true; return next;
    });
    if (changed) {
      const coverage = this.data.inputCoverage || {}, latest = coverage[threadId];
      const receipt = latest && exact.get(latest.dispatchId);
      this.commit(rows, threadId, recent, receipt && latest.epoch === epoch && (!latest.nativeThreadId || latest.nativeThreadId === nativeThreadId)
        ? { ...coverage, [threadId]: { ...latest, nativeThreadId } } : coverage);
    }
  }
  terminal(threadId, turnId) { const rows = this.data.rows.map(r => r.threadId === threadId && recoveryRow(r) && r.dispatchedAt && r.turnId === turnId ? { ...r, state: 'unknown', ended: true } : r); if (rows.some((r,i) => r !== this.data.rows[i] && r.state !== this.data.rows[i].state)) this.safeCommit(rows, threadId); }
  rewind(threadId) { const rows = this.data.rows.map(r => r.threadId === threadId && recoveryRow(r) && r.state !== 'skipped' ? { ...r, state: 'unknown', historyChanged: true } : r); if (rows.some((r,i) => r !== this.data.rows[i])) this.safeCommit(rows, threadId); }
  safeCommit(rows, id) { try { this.commit(rows,id); } catch { this.unavailable = true; this.notify(id); } }
  list(threadId, cursor) { if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 100)) throw fail('Invalid saved-message cursor'); const all = this.data.rows.filter(r => r.threadId === threadId && recoveryRow(r)).sort((a,b) => Number(Boolean(a.replacedBy)) - Number(Boolean(b.replacedBy)) || a.createdAt - b.createdAt); const index = cursor ? all.findIndex(r => r.id === cursor) + 1 : 0; if (cursor && !index) throw fail('Saved messages changed. Reload the list.'); const page = all.slice(index, index + 20); return { ...this.summary(threadId), confirmedIds: this.data.rows.filter(r => r.threadId === threadId && r.state === 'confirmed').slice(-128).map(r => r.id), discardedIds: this.data.rows.filter(r => r.threadId === threadId && r.discardedAt).slice(-128).map(r => r.id), items: page.map(r => ({ id: r.id, canDiscard: this.canDiscard(r), createdAt: r.createdAt, state: r.queuePaused && r.state === 'saved' && !r.dispatchedAt ? 'queued-paused' : r.state !== 'skipped' && this.needsReview(r) ? 'unknown' : r.queuedFor && r.state === 'saved' && !r.dispatchedAt ? 'queued' : r.state, preview: r.payload?.message?.slice(0,250) || '', turnId: r.turnId, replacedBy: r.replacedBy, skipped: r.state === 'skipped', historyChanged: r.historyChanged, dismissed: Boolean(r.dismissedAt) })), nextCursor: all.length > index + page.length ? page.at(-1)?.id : null }; }
  read(threadId, id) { const r = this.get(threadId,id); if (r?.state === 'confirmed') return { threadId, id, state: 'confirmed' }; if (!r?.payload) throw fail('This input is already confirmed or no longer available.'); return structuredClone(r); }
}
module.exports = { OfficeUserSends };
