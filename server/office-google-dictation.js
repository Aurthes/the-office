"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { EnvHttpProxyAgent } = require("undici");
const { emptyUsage } = require("./office-usage-adapters");

const MISSING_KEY = "Configure GEMINI_API_KEY on the Office server to use Google dictation.";
const INVALID_KEY = "Check the Gemini dictation API key on the Office server.";
const RATE_LIMITED = "Dictation is rate limited. Please try again shortly.";
const UNREADABLE = "The dictation service could not read this recording. Please record again.";
const NO_TEXT = "No text recognized. Retry transcription or download the recording.";
const TEMPORARY = "Dictation is temporarily unavailable. Please try again shortly.";
const INVALID_RESPONSE = "The dictation service returned an unexpected response.";
const DEFAULT_MODEL = "gemini-2.5-flash";
const COOLDOWN_MS = 60000;
const MAX_KEY_BYTES = 4096;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_BODY_CHARS = 500000;
const TRANSCRIPTION_PROMPT =
  "Transcribe the spoken audio verbatim. Preserve the original language(s), including Chinese/English code-switching and technical terms. Output only the transcript text with no commentary, prefixes, or markdown formatting.";

const isCount = n => Number.isSafeInteger(n) && n >= 0;

function readPrivateKeyFile(file) {
  if (!file || typeof file !== "string") return null;
  let fd;
  try {
    const lstat = fs.lstatSync(file);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size <= 0 || lstat.size > MAX_KEY_BYTES) return null;
    const realParent = fs.realpathSync(path.dirname(file));
    const realFile = fs.realpathSync(file);
    if (realFile !== path.join(realParent, path.basename(file))) return null;
    fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_KEY_BYTES) return null;
    const buf = Buffer.alloc(stat.size);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const value = buf.subarray(0, bytesRead).toString("utf8").trim();
    if (!value || /[\r\n\0]/.test(value)) return null;
    return value;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function geminiTranscriptionUsage(metadata) {
  const unknown = { usage: emptyUsage(), unit: "unknown", durationSeconds: null, usageReason: "usageUnavailable" };
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return unknown;
  const input = metadata.promptTokenCount;
  const output = metadata.candidatesTokenCount;
  if (input === undefined && output === undefined) return unknown;
  if (!isCount(input) || !isCount(output)) return { ...unknown, usageReason: "invalidUsage" };
  const total = input + output;
  if (!Number.isSafeInteger(total)) return { ...unknown, usageReason: "invalidUsage" };
  return { usage: { ...emptyUsage(), input, output, total }, unit: "tokens", durationSeconds: null, usageReason: null };
}

function extractGeminiTranscript(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.candidates)) return { valid: false, text: "" };
  if (data.candidates.length === 0) return { valid: true, text: "" };
  const parts = data.candidates[0]?.content?.parts;
  if (parts !== undefined && !Array.isArray(parts)) return { valid: false, text: "" };
  const text = (parts || [])
    .filter(part => part && typeof part === "object" && !part.thought && typeof part.text === "string")
    .map(part => part.text)
    .join("")
    .trim();
  return { valid: true, text };
}

function createOfficeGoogleDictation({
  token,
  findThread,
  dictationAllowed = () => true,
  directory = null,
  keyFile = null,
  model = null,
  endpoint = null,
  fetchImpl = null,
  onStatus = () => {},
  onUsage = () => {},
}) {
  const requests = new Set(), work = new Set();
  const resolvedKeyFile = keyFile || (directory ? path.join(directory, "gemini-api-key") : null);
  let status, blockedUntil = 0, blockedError, blockedKeyHash = null, timer, closed = false, dispatcher, notifyingStatus = false;

  const failure = (message, httpStatus = 503, disable = false, retryMs = disable ? COOLDOWN_MS : 0) =>
    Object.assign(new Error(message), { httpStatus, disable, retryMs });

  const keyDigest = value => crypto.createHash("sha256").update(value).digest("hex");

  function provider() {
    const envKey = typeof process.env.GEMINI_API_KEY === "string" ? process.env.GEMINI_API_KEY.trim() : "";
    if (envKey && !/[\r\n\0]/.test(envKey)) return { key: envKey, source: "env" };
    const fileKey = readPrivateKeyFile(resolvedKeyFile);
    if (fileKey) return { key: fileKey, source: "file" };
    return null;
  }

  function resolveModel() {
    if (typeof model === "string" && model.trim()) return model.trim();
    const envModel = typeof process.env.CLAW3D_GEMINI_TRANSCRIPTION_MODEL === "string"
      ? process.env.CLAW3D_GEMINI_TRANSCRIPTION_MODEL.trim() : "";
    return envModel || DEFAULT_MODEL;
  }

  function resolveUrl(activeModel) {
    if (typeof endpoint === "function") return endpoint(activeModel);
    if (typeof endpoint === "string" && endpoint) return endpoint;
    return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(activeModel)}:generateContent`;
  }

  function publish(available, reason = null, retryAt = null) {
    const next = { dictation: available, dictationReason: reason, dictationRetryAt: retryAt };
    if (!closed && JSON.stringify(next) !== JSON.stringify(status)) {
      status = next;
      if (!notifyingStatus) {
        notifyingStatus = true;
        try { onStatus(next); } finally { notifyingStatus = false; }
      }
    }
  }

  function refresh({ reset = false } = {}) {
    if (closed) return;
    if (reset) { blockedUntil = 0; blockedKeyHash = null; clearTimeout(timer); }
    const auth = provider();
    if (!auth) return publish(false, MISSING_KEY);
    // If an auth failure disabled a previous key and the operator replaced it,
    // lift the stale auth cooldown immediately without requiring a restart.
    if (blockedUntil > Date.now() && blockedError?.disable && blockedKeyHash && blockedKeyHash !== keyDigest(auth.key)) {
      blockedUntil = 0; blockedKeyHash = null; clearTimeout(timer);
    }
    if (blockedUntil > Date.now()) return publish(!blockedError.disable, blockedError.message, blockedUntil);
    blockedUntil = 0; blockedKeyHash = null;
    publish(true);
  }

  function block(error, keyHash = null) {
    if (closed || (blockedUntil > Date.now() && blockedError.disable && !error.disable)) return;
    blockedUntil = Date.now() + error.retryMs;
    blockedError = error;
    blockedKeyHash = error.disable ? keyHash : null;
    refresh();
    clearTimeout(timer);
    timer = setTimeout(() => refresh(), error.retryMs);
    timer.unref?.();
  }

  function retryDelay(response) {
    const value = response.headers.get("retry-after");
    const seconds = value && Number(value);
    const delay = Number.isFinite(seconds) && value ? seconds * 1000 : Date.parse(value || "") - Date.now();
    return Number.isFinite(delay) ? Math.max(15000, Math.min(900000, delay)) : COOLDOWN_MS;
  }

  async function transcribe(audio, signal, owner) {
    const auth = provider();
    if (!auth) throw failure(MISSING_KEY, 503, true);
    signal.throwIfAborted();
    const activeModel = resolveModel();
    const activeKeyHash = keyDigest(auth.key);
    const observation = {
      ...owner,
      attemptId: crypto.randomUUID(),
      providerKind: "geminiApi",
      configuredModel: activeModel,
      usage: emptyUsage(),
      unit: "unknown",
      durationSeconds: null,
      usageReason: "upstreamUnavailable",
      status: "unknown",
    };
    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      try {
        const pending = onUsage({ ...observation, observedAt: new Date().toISOString() });
        pending?.catch?.(() => {});
      } catch {
        /* Metering never breaks transcription. */
      }
    };
    try {
      const requestFetch = fetchImpl || fetch;
      const body = JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { text: TRANSCRIPTION_PROMPT },
            { inlineData: { mimeType: "audio/wav", data: audio.toString("base64") } },
          ],
        }],
        generationConfig: { temperature: 0 },
      });
      const response = await requestFetch(resolveUrl(activeModel), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": auth.key,
        },
        body,
        signal,
        redirect: "error",
        dispatcher: dispatcher ||= new EnvHttpProxyAgent({ keepAliveTimeout: 60000, keepAliveMaxTimeout: 60000 }),
      });
      observation.providerRequestId =
        response.headers.get("x-request-id") ||
        response.headers.get("x-goog-request-id") ||
        null;
      observation.status = response.ok ? "completed" : "failed";
      if (!response.ok) await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        const err = failure(INVALID_KEY, 503, true);
        err.keyHash = activeKeyHash;
        throw err;
      }
      if (response.status === 429) throw failure(RATE_LIMITED, 503, false, retryDelay(response));
      if ([400, 413, 422].includes(response.status)) throw failure(UNREADABLE, 422, false);
      if (!response.ok) throw failure(TEMPORARY);
      if (!/application\/json/i.test(response.headers.get("content-type") || "")) {
        await response.body?.cancel();
        throw failure(INVALID_RESPONSE);
      }
      let data;
      try {
        const textBody = await response.text();
        if (textBody.length > MAX_BODY_CHARS) throw new Error();
        data = JSON.parse(textBody);
      } catch {
        if (signal.aborted) throw signal.reason;
        throw failure(INVALID_RESPONSE);
      }
      Object.assign(observation, geminiTranscriptionUsage(data?.usageMetadata));
      record();
      const extracted = extractGeminiTranscript(data);
      if (!extracted.valid) throw failure(INVALID_RESPONSE);
      if (!extracted.text) throw failure(NO_TEXT, 422, false);
      return extracted.text;
    } catch (error) {
      observation.status = signal.aborted ? "interrupted" : "failed";
      record();
      throw error;
    }
  }

  const handler = async (req, res) => {
    const controller = new AbortController();
    const disconnected = () => { if (!res.writableEnded) controller.abort(); };
    res.once("close", disconnected);
    try {
      const given = Buffer.from(req.headers.authorization || ""), expected = Buffer.from("Bearer " + token);
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
        throw failure("Authentication required", 401, false);
      }
      let owner;
      try {
        const thread = findThread(new URL(req.url, "http://localhost").searchParams.get("threadId"));
        owner = { officeAgentId: thread.id, contextNativeThreadId: thread.agyBinding || null };
      } catch {
        throw failure("Session not found or archived.", 404, false);
      }
      if (!dictationAllowed(owner.officeAgentId)) throw failure("Dictation is unavailable for this conversation.", 409, false);
      if (closed) throw failure(TEMPORARY, 503, false);
      refresh();
      if (!status.dictation || blockedUntil > Date.now()) throw failure(status.dictationReason);
      if (requests.size >= 2) throw failure("Transcription is busy; please try again shortly.", 429, false);
      requests.add(controller);
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_AUDIO_BYTES) throw failure("Recording exceeds 20 MB.", 413, false);
        chunks.push(chunk);
      }
      if (!size) throw failure("No audio recorded. Check the microphone and retry.", 400, false);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
      const pending = transcribe(Buffer.concat(chunks), signal, owner);
      work.add(pending);
      let text;
      try { text = await pending; } finally { work.delete(pending); }
      if (!res.destroyed) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ text }));
      }
    } catch (cause) {
      if (controller.signal.aborted || closed) return;
      const error = cause?.httpStatus ? cause : failure(TEMPORARY);
      if (error.disable || error.retryMs) block(error, error.keyHash || null);
      if (!res.destroyed) {
        res.writeHead(error.httpStatus, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: error.message + " Recording kept.", dictation: status }));
      }
    } finally {
      requests.delete(controller);
      res.removeListener("close", disconnected);
    }
  };

  handler.refresh = refresh;
  handler.status = () => {
    refresh();
    return { ...status };
  };
  handler.close = () => {
    closed = true;
    clearTimeout(timer);
    for (const request of requests) request.abort();
    return Promise.allSettled([...work]).then(() => dispatcher?.destroy()).catch(() => {});
  };
  refresh();
  return handler;
}

module.exports = { createOfficeGoogleDictation, geminiTranscriptionUsage, extractGeminiTranscript, readPrivateKeyFile };
