"use strict";

const { handle: defaultHandleFrame, canonicalToolName } = require("./office-todo-mcp");
const { filterMcpToolsForRole } = require("./office-mcp-role-scope");
const { bytes, digest, component } = require("./office-management-measurements");

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const NOOP_METER = { enabled: false, projectionEnabled: false, record() {}, fingerprint: () => "" };
const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

function isLoopbackAddress(remoteAddress) {
  return typeof remoteAddress === "string" && LOOPBACK_ADDRESSES.has(remoteAddress);
}

function parseBearerToken(headerValue) {
  if (typeof headerValue !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  return match ? match[1] : null;
}

function writeJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (status, code, message) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(message), { status, rpcCode: code }));
    };
    req.on("data", chunk => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        req.resume();
        return fail(413, null, "Payload Too Large");
      }
      chunks.push(chunk);
    });
    req.on("error", () => fail(400, -32700, "Request read failed"));
    req.on("aborted", () => fail(400, -32700, "Request aborted"));
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Parse error"), { status: 400, rpcCode: -32700 }));
      }
    });
  });
}

function safeResolveCompany(resolveCompany, actor) {
  if (typeof resolveCompany !== "function") return null;
  try {
    return resolveCompany(actor) ?? null;
  } catch {
    return null;
  }
}

function recordCatalog(meter, tools) {
  if (!meter?.enabled) return;
  try {
    const catalog = JSON.stringify({ tools });
    const parts = { todo: 0, question: 0, other: 0 };
    for (const tool of tools) parts[component(tool.name)] += bytes(JSON.stringify(tool));
    meter.record({
      kind: "catalog",
      component: "catalogPacket",
      operation: "discoveredToNative",
      bytes: bytes(catalog),
      todoBytes: parts.todo,
      questionBytes: parts.question,
      sharedBytes: parts.other,
      wrapperBytes: bytes(catalog) - parts.todo - parts.question - parts.other,
      toolCount: tools.length,
      sourceHash: digest(catalog),
    });
  } catch { /* numeric observation is optional */ }
}

function createOfficeMcpHttpHandler({
  resolveActor,
  dispatch,
  resolveCompany = null,
  filterTools = null,
  env = process.env,
  handleFrame = defaultHandleFrame,
  meter = NOOP_METER,
  backend = "antigravity",
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
}) {
  return async function handleOfficeMcpHttp(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress) || req.headers?.origin) {
      return writeJson(res, 403, { error: "Forbidden" });
    }
    const credential = parseBearerToken(req.headers?.authorization);
    const actor = credential ? resolveActor(credential) : null;
    if (!actor) {
      return writeJson(res, 401, { error: "Unauthorized" });
    }
    if (req.method === "DELETE") {
      res.writeHead(204);
      return res.end();
    }
    if (req.method !== "POST") {
      return writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST, DELETE" });
    }

    let frame;
    try {
      frame = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
      if (error.status === 413) return writeJson(res, 413, { error: "Payload Too Large" });
      return writeJson(res, error.status || 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: error.rpcCode || -32700, message: error.message || "Parse error" },
      });
    }

    if (!frame || typeof frame !== "object" || Array.isArray(frame) || typeof frame.method !== "string") {
      return writeJson(res, 400, {
        jsonrpc: "2.0",
        id: frame && typeof frame === "object" && !Array.isArray(frame) && frame.id !== undefined ? frame.id : null,
        error: { code: -32600, message: "Invalid Request" },
      });
    }

    // JSON-RPC notifications (e.g. notifications/initialized) carry no id and expect 202 Accepted.
    if (frame.id === undefined) {
      res.writeHead(202);
      return res.end();
    }

    try {
      const hasRoleScope = typeof resolveCompany === "function" || typeof filterTools === "function";
      const applyRoleFilter = (tools, company) => (
        typeof filterTools === "function"
          ? filterTools(tools, { company, actorId: actor, env })
          : filterMcpToolsForRole(tools, { company, actorId: actor, env })
      );
      if (frame.method === "tools/call" && hasRoleScope) {
        const rawToolName = frame.params?.name;
        if (typeof rawToolName === "string" && rawToolName.trim()) {
          const company = safeResolveCompany(resolveCompany, actor);
          const resolvedName = canonicalToolName(rawToolName);
          const namesToCheck = resolvedName && resolvedName !== rawToolName ? [rawToolName, resolvedName] : [rawToolName];
          const allowed = namesToCheck.every(name => applyRoleFilter([{ name }], company).length > 0);
          if (!allowed) {
            return writeJson(res, 200, {
              jsonrpc: "2.0",
              id: frame.id,
              result: {
                isError: true,
                content: [{ type: "text", text: `Tool '${rawToolName}' is not permitted for your role` }],
              },
            });
          }
        }
      }
      const shouldScopeList = frame.method === "tools/list" && hasRoleScope;
      const rawResult = await handleFrame(frame, {
        call: (method, params) => dispatch(actor, credential, method, params),
        verify: null,
        meter: shouldScopeList ? NOOP_METER : meter,
        backend: typeof backend === "function" ? backend(actor) : backend,
      });
      let result = rawResult;
      if (shouldScopeList && rawResult && Array.isArray(rawResult.tools)) {
        const company = safeResolveCompany(resolveCompany, actor);
        const filteredTools = applyRoleFilter(rawResult.tools, company);
        result = { ...rawResult, tools: filteredTools };
        recordCatalog(meter, filteredTools);
      }
      return writeJson(res, 200, { jsonrpc: "2.0", id: frame.id, result });
    } catch (error) {
      return writeJson(res, 200, {
        jsonrpc: "2.0",
        id: frame.id,
        error: { code: -32601, message: error?.message || "Method not found" },
      });
    }
  };
}

module.exports = { createOfficeMcpHttpHandler, isLoopbackAddress, parseBearerToken };
