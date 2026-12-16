"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  DatabaseSync = null;
}

const DEFAULT_CONVERSATIONS_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations");
const DEFAULT_BRAIN_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
const VALID_NATIVE_ID_RE = /^[A-Za-z0-9._-]+$/;
const OFFICE_IDENTITIES_PREFIX = "Original Office message identities: ";
const STEP_TYPE_PLANNER_RESPONSE = 15;
const STEP_TYPE_ERROR_MESSAGE = 17;
const STEP_STATUS_ERROR = 7;

const CANONICAL_GRPC_STATUS_RE = /^(NOT_FOUND|INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|BAD_GATEWAY|SERVICE_UNAVAILABLE|GATEWAY_TIMEOUT|INVALID_ARGUMENT|FAILED_PRECONDITION|ABORTED|UNKNOWN|UNIMPLEMENTED|DATA_LOSS|BAD_REQUEST|TOO_MANY_REQUESTS|PERMISSION_DENIED|FORBIDDEN|UNAUTHENTICATED|UNAUTHORIZED|CONFLICT|OUT_OF_RANGE|INTERNAL_SERVER_ERROR)(?:\s*\(\s*(?:(?:code|status|http(?:\s+status)?)\s*[:=]?\s*)?([45]\d{2})\s*\))?\s*(?::(?:\s|$)|$)/;
const CANONICAL_CUSTOM_STATUS_CODE_RE = /^([A-Z][A-Z0-9_]{2,})\s*\(\s*(?:code|status|http(?:\s+status)?)\s*[:=]?\s*([45]\d{2})\s*\)\s*(?::(?:\s|$)|$)/;
const CANONICAL_HTTP_ERROR_RE = /^(?:(?:(?:API|model|upstream|server|request|provider|gateway)\s+)?(?:error|failed|failure)\s*\(\s*(?:code|status|http(?:\s+status)?)\s*[:=]?\s*([45]\d{2})\s*\)|HTTP(?:\s+(?:error|status))?\s+([45]\d{2}))\s*(?::(?:\s|$)|$)/i;
const CANONICAL_TRANSPORT_RE = /^transport\s+error(?:\s*\([^)]*\))?\s*(?::(?:\s|$)|$)/i;

function decodeProtoFields(input) {
  const fields = new Map();
  if (!input || !input.length) return fields;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let offset = 0;
  while (offset < buf.length) {
    let key = 0n;
    let shift = 0n;
    let validVarint = false;
    for (let count = 0; count < 10 && offset < buf.length; count++) {
      const byte = BigInt(buf[offset++]);
      key |= (byte & 0x7fn) << shift;
      if ((byte & 0x80n) === 0n) {
        validVarint = true;
        break;
      }
      shift += 7n;
    }
    if (!validVarint) break;
    const fieldNumber = Number(key >> 3n);
    const wireType = Number(key & 7n);
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber <= 0) break;

    let value;
    if (wireType === 0) {
      let num = 0n;
      let s = 0n;
      let ok = false;
      for (let count = 0; count < 10 && offset < buf.length; count++) {
        const byte = BigInt(buf[offset++]);
        num |= (byte & 0x7fn) << s;
        if ((byte & 0x80n) === 0n) {
          ok = true;
          break;
        }
        s += 7n;
      }
      if (!ok) break;
      value = Number(num);
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) break;
      value = buf.subarray(offset, offset + 8);
      offset += 8;
    } else if (wireType === 2) {
      let len = 0;
      let s = 0;
      let ok = false;
      for (let count = 0; count < 5 && offset < buf.length; count++) {
        const byte = buf[offset++];
        len |= (byte & 0x7f) << s;
        if ((byte & 0x80) === 0) {
          ok = true;
          break;
        }
        s += 7;
      }
      if (!ok || len < 0 || offset + len > buf.length) break;
      value = buf.subarray(offset, offset + len);
      offset += len;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) break;
      value = buf.subarray(offset, offset + 4);
      offset += 4;
    } else {
      break;
    }

    let list = fields.get(fieldNumber);
    if (!list) {
      list = [];
      fields.set(fieldNumber, list);
    }
    list.push({ wireType, value });
  }
  return fields;
}

function firstProtoBytes(fields, num) {
  const entry = fields.get(num)?.find(item => item.wireType === 2);
  return entry ? entry.value : null;
}

function firstProtoString(fields, num) {
  const bytes = firstProtoBytes(fields, num);
  if (!bytes) return null;
  const text = bytes.toString("utf8").trim();
  return text || null;
}

function allProtoStrings(fields, num) {
  return (fields.get(num) || [])
    .filter(item => item.wireType === 2)
    .map(item => item.value.toString("utf8").trim())
    .filter(Boolean);
}

function firstProtoVarint(fields, num) {
  const entry = fields.get(num)?.find(item => item.wireType === 0);
  return entry && Number.isSafeInteger(entry.value) ? entry.value : null;
}

function validHttpCode(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

function extractCanonicalFromText(body) {
  if (typeof body !== "string" || !body.trim()) return null;
  const text = body.trim();
  const grpcMatch = CANONICAL_GRPC_STATUS_RE.exec(text) || CANONICAL_CUSTOM_STATUS_CODE_RE.exec(text);
  if (grpcMatch) {
    return {
      grpcStatus: grpcMatch[1],
      httpCode: grpcMatch[2] ? Number(grpcMatch[2]) : null,
      transport: false,
    };
  }
  const httpMatch = CANONICAL_HTTP_ERROR_RE.exec(text);
  if (httpMatch) {
    return {
      grpcStatus: null,
      httpCode: Number(httpMatch[1] || httpMatch[2]),
      transport: false,
    };
  }
  if (CANONICAL_TRANSPORT_RE.test(text)) {
    const codeMatch = /\b(?:http|status|code)\s*[:=]?\s*([45]\d{2})\b/i.exec(text);
    const httpCode = codeMatch ? Number(codeMatch[1]) : null;
    let grpcStatus = null;
    if (/\bINVALID_ARGUMENT\b|\bBAD_REQUEST\b/.test(text)) grpcStatus = "INVALID_ARGUMENT";
    else if (/\bPERMISSION_DENIED\b|\bFORBIDDEN\b/.test(text)) grpcStatus = "PERMISSION_DENIED";
    else if (/\bUNAUTHENTICATED\b|\bUNAUTHORIZED\b/.test(text)) grpcStatus = "UNAUTHENTICATED";
    else if (/\bRESOURCE_EXHAUSTED\b|\bTOO_MANY_REQUESTS\b/.test(text)) grpcStatus = "RESOURCE_EXHAUSTED";
    return { grpcStatus, httpCode, transport: true };
  }
  return null;
}

function classifyCanonicalError({ httpCode = null, grpcStatus = null, reason = null, message = "", source = null } = {}) {
  const codeNum = validHttpCode(httpCode);
  const statusName = typeof grpcStatus === "string" && grpcStatus.trim() ? grpcStatus.trim().toUpperCase() : null;
  const reasonName = typeof reason === "string" && reason.trim() ? reason.trim().toUpperCase() : null;
  const msg = typeof message === "string" ? message.trim() : "";
  const extra = source ? { source } : {};

  if (codeNum === 401 || statusName === "UNAUTHENTICATED" || statusName === "UNAUTHORIZED") {
    return { phase: "action_required", code: "auth_required", message: msg, ...extra };
  }
  if (codeNum === 403 || statusName === "PERMISSION_DENIED" || statusName === "FORBIDDEN") {
    return { phase: "action_required", code: "permission_denied", message: msg, ...extra };
  }
  if (
    codeNum === 429 ||
    statusName === "RESOURCE_EXHAUSTED" ||
    statusName === "TOO_MANY_REQUESTS" ||
    (reasonName && /QUOTA|RATE_LIMIT|CAPACITY/.test(reasonName))
  ) {
    let code;
    if (reasonName && /QUOTA/.test(reasonName)) code = "quota_exceeded";
    else if (reasonName && /CAPACITY/.test(reasonName)) code = "capacity_exceeded";
    else if (reasonName && /RATE_LIMIT/.test(reasonName)) code = "rate_limited";
    else if (statusName === "RESOURCE_EXHAUSTED") code = "resource_exhausted";
    else code = "rate_limited";
    return { phase: "rate_limited", code, message: msg, ...extra };
  }
  if (codeNum === 400 || statusName === "INVALID_ARGUMENT" || statusName === "BAD_REQUEST") {
    return {
      phase: "action_required",
      code: "invalid_argument",
      message: msg,
      additionalDetails: "Refresh this session or switch models before retrying.",
      ...extra,
    };
  }
  if (
    (codeNum !== null && codeNum >= 402 && codeNum <= 428 && codeNum !== 403 && codeNum !== 404) ||
    statusName === "FAILED_PRECONDITION" ||
    statusName === "UNIMPLEMENTED" ||
    statusName === "OUT_OF_RANGE"
  ) {
    return {
      phase: "action_required",
      code: "request_rejected",
      message: msg,
      additionalDetails: "Check the request or refresh this session before retrying.",
      ...extra,
    };
  }
  let code;
  if (statusName) code = statusName.toLowerCase();
  else if (codeNum !== null) code = codeNum === 404 ? "not_found" : `http_${codeNum}`;
  else if (/\b(eof|transport\s+error|connection\s+(reset|closed|refused|lost|timed\s*out))\b/i.test(msg)) code = "transport_error";
  else code = "step_error";
  return { phase: "failed", code, message: msg, ...extra };
}

function parseErrorInfoReason(jsonStrings) {
  for (const raw of jsonStrings) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.reason === "string" && parsed.reason.trim()) return parsed.reason.trim();
    } catch { /* ignore non-JSON entries */ }
  }
  return null;
}

function extractAgentError(row) {
  let httpCode = null;
  let grpcStatus = null;
  let reason = null;
  let message = null;

  if (row.step_type === STEP_TYPE_ERROR_MESSAGE && row.step_payload) {
    const top = decodeProtoFields(row.step_payload);
    const f24Bytes = firstProtoBytes(top, 24);
    const f24 = f24Bytes ? decodeProtoFields(f24Bytes) : null;
    const f3Bytes = f24 ? firstProtoBytes(f24, 3) : null;
    const f3 = f3Bytes ? decodeProtoFields(f3Bytes) : null;
    if (f3) {
      const f1 = firstProtoString(f3, 1);
      const f2 = firstProtoString(f3, 2);
      const f5 = firstProtoString(f3, 5);
      const f7 = firstProtoVarint(f3, 7);
      const f9 = firstProtoString(f3, 9);
      const f10 = allProtoStrings(f3, 10);

      httpCode = validHttpCode(f7);
      reason = parseErrorInfoReason(f10);

      let jsonMessage = null;
      if (f5) {
        try {
          const parsed = JSON.parse(f5);
          const err = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
          if (httpCode === null) httpCode = validHttpCode(err?.code);
          if (typeof err?.status === "string" && err.status.trim()) grpcStatus = err.status.trim();
          if (typeof err?.message === "string" && err.message.trim()) jsonMessage = err.message.trim();
          if (!reason && Array.isArray(err?.details)) {
            for (const detail of err.details) {
              if (typeof detail?.reason === "string" && detail.reason.trim()) {
                reason = detail.reason.trim();
                break;
              }
            }
          }
        } catch { /* ignore non-JSON f5 */ }
      }
      message = f2 || f9 || f1 || jsonMessage;
    }
  }

  if (!message && row.error_details) {
    const ed = decodeProtoFields(row.error_details);
    message = firstProtoString(ed, 2) || firstProtoString(ed, 1);
  }

  if (message && (httpCode === null || !grpcStatus)) {
    const parsedText = extractCanonicalFromText(message);
    if (parsedText) {
      if (httpCode === null) httpCode = parsedText.httpCode;
      if (!grpcStatus) grpcStatus = parsedText.grpcStatus;
    }
  }

  const finalMessage = (message || "Antigravity step failed.").slice(0, 1000);
  return classifyCanonicalError({ httpCode, grpcStatus, reason, message: finalMessage, source: "agy-db" });
}

function resolveDbPath(nativeId, conversationsDir) {
  if (typeof nativeId !== "string" || !nativeId || nativeId === "." || nativeId === ".." || !VALID_NATIVE_ID_RE.test(nativeId)) {
    return null;
  }
  const baseDir = conversationsDir || DEFAULT_CONVERSATIONS_DIR;
  const dbPath = path.join(baseDir, `${nativeId}.db`);
  if (!fs.existsSync(dbPath)) return null;
  return dbPath;
}

function readLatestAgyStepIndex(nativeId, { conversationsDir } = {}) {
  if (!DatabaseSync) return null;
  const dbPath = resolveDbPath(nativeId, conversationsDir);
  if (!dbPath) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT MAX(idx) AS maxIdx FROM steps").get();
    return Number.isSafeInteger(row?.maxIdx) ? row.maxIdx : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore close error */ }
  }
}

function inspectAgyTurnOutcome(nativeId, stepBefore, { conversationsDir } = {}) {
  if (!DatabaseSync) return { known: false };
  const dbPath = resolveDbPath(nativeId, conversationsDir);
  if (!dbPath) return { known: false };
  const baseline = Number.isSafeInteger(stepBefore) ? stepBefore : -1;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT idx, step_type, status, error_details, step_payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1").get(baseline);
    if (!row) return { known: false };
    const isErrorStep = row.step_type === STEP_TYPE_ERROR_MESSAGE ||
      (row.step_type === STEP_TYPE_PLANNER_RESPONSE && row.status === STEP_STATUS_ERROR);
    if (!isErrorStep) {
      return { known: true, stepIdx: row.idx, stepType: row.step_type, stepStatus: row.status, error: null };
    }
    return {
      known: true,
      stepIdx: row.idx,
      stepType: row.step_type,
      stepStatus: row.status,
      error: extractAgentError(row),
    };
  } catch {
    return { known: false };
  } finally {
    try { db?.close(); } catch { /* ignore close error */ }
  }
}

function resolveBrainLogsDir(nativeId, { conversationsDir, brainDir } = {}) {
  if (typeof nativeId !== "string" || !nativeId || nativeId === "." || nativeId === ".." || !VALID_NATIVE_ID_RE.test(nativeId)) {
    return null;
  }
  const baseBrainDir = brainDir || (conversationsDir ? path.join(path.dirname(conversationsDir), "brain") : DEFAULT_BRAIN_DIR);
  return path.join(baseBrainDir, nativeId, ".system_generated", "logs");
}

function extractTrailingOfficeIdentities(content) {
  if (typeof content !== "string" || !content) return null;
  let body = content;
  const openIdx = content.indexOf("<USER_REQUEST>");
  if (openIdx >= 0) {
    const closeIdx = content.lastIndexOf("</USER_REQUEST>");
    if (closeIdx > openIdx) {
      body = content.slice(openIdx + "<USER_REQUEST>".length, closeIdx);
    }
  }
  const trimmed = body.trimEnd();
  if (!trimmed) return null;
  const lastNewline = trimmed.lastIndexOf("\n");
  const lastLine = lastNewline >= 0 ? trimmed.slice(lastNewline + 1) : trimmed;
  if (!lastLine.startsWith(OFFICE_IDENTITIES_PREFIX)) return null;
  try {
    const parsed = JSON.parse(lastLine.slice(OFFICE_IDENTITIES_PREFIX.length));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function identitiesMatch(actualList, expectedList) {
  if (!Array.isArray(actualList) || !Array.isArray(expectedList) || !expectedList.length) return false;
  return expectedList.every(expected => {
    if (!expected || typeof expected.uid !== "string" || !expected.uid) return false;
    return actualList.some(entry => {
      if (!entry || typeof entry !== "object") return false;
      if (entry.uid !== expected.uid) return false;
      if (expected.sourceKind && entry.sourceKind !== expected.sourceKind) return false;
      if (expected.senderId && entry.senderId !== expected.senderId) return false;
      return true;
    });
  });
}

function statPart(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function readAgyTranscriptSignature(nativeId, { conversationsDir, brainDir } = {}) {
  const logsDir = resolveBrainLogsDir(nativeId, { conversationsDir, brainDir });
  if (!logsDir) return null;
  return `${statPart(path.join(logsDir, "transcript.jsonl"))}|${statPart(path.join(logsDir, "transcript_full.jsonl"))}`;
}

function scanTranscriptFileForReceipt(filePath, expectedIdentities, { onlyStepIndices = null } = {}) {
  if (!fs.existsSync(filePath)) return { exists: false, match: null, truncatedStepIndices: new Set(), hasTruncated: false };
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return { exists: true, match: null, truncatedStepIndices: new Set(), hasTruncated: false };
  }
  const truncatedStepIndices = new Set();
  let hasTruncated = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let step;
    try {
      step = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!step || step.type !== "USER_INPUT" || typeof step.content !== "string") continue;
    const stepIndex = Number.isSafeInteger(step.step_index) ? step.step_index : null;
    if (onlyStepIndices && onlyStepIndices.size > 0 && stepIndex !== null && !onlyStepIndices.has(stepIndex)) continue;
    const identities = extractTrailingOfficeIdentities(step.content);
    if (identitiesMatch(identities, expectedIdentities)) {
      return {
        exists: true,
        match: {
          matched: true,
          stepIndex,
          createdAt: typeof step.created_at === "string" ? step.created_at : null,
        },
        truncatedStepIndices,
        hasTruncated,
      };
    }
    if (Array.isArray(step.truncated_fields) && step.truncated_fields.includes("content")) {
      hasTruncated = true;
      if (stepIndex !== null) truncatedStepIndices.add(stepIndex);
    }
  }
  return { exists: true, match: null, truncatedStepIndices, hasTruncated };
}

function findAgyTranscriptUserInputReceipt(nativeId, expectedIdentities, { conversationsDir, brainDir } = {}) {
  if (!Array.isArray(expectedIdentities) || !expectedIdentities.length) return null;
  if (expectedIdentities.some(item => !item || typeof item.uid !== "string" || !item.uid)) return null;
  const logsDir = resolveBrainLogsDir(nativeId, { conversationsDir, brainDir });
  if (!logsDir) return null;
  const compactPath = path.join(logsDir, "transcript.jsonl");
  const compact = scanTranscriptFileForReceipt(compactPath, expectedIdentities);
  if (compact.match) return { ...compact.match, source: "transcript" };
  if (!compact.exists || compact.hasTruncated) {
    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    const full = scanTranscriptFileForReceipt(fullPath, expectedIdentities, {
      onlyStepIndices: compact.exists && compact.truncatedStepIndices.size > 0 ? compact.truncatedStepIndices : null,
    });
    if (full.match) return { ...full.match, source: "transcript_full" };
  }
  return null;
}

module.exports = {
  DEFAULT_CONVERSATIONS_DIR,
  DEFAULT_BRAIN_DIR,
  STEP_TYPE_PLANNER_RESPONSE,
  STEP_TYPE_ERROR_MESSAGE,
  STEP_STATUS_ERROR,
  decodeProtoFields,
  extractCanonicalFromText,
  classifyCanonicalError,
  readLatestAgyStepIndex,
  inspectAgyTurnOutcome,
  extractTrailingOfficeIdentities,
  readAgyTranscriptSignature,
  findAgyTranscriptUserInputReceipt,
};
