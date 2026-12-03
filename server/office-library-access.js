"use strict";

const { createHmac, timingSafeEqual } = require("node:crypto");
const header = "x-office-library-grant";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const methods = { list: "GET", download: "GET", upload: "POST", replace: "PUT", delete: "DELETE" };
const ttl = 120_000;
const signature = (secret, data) => createHmac("sha256", secret).update("office-library-v1:" + data).digest("base64url");

function libraryAccess(input, getAgent, secret, port = 3033, now = Date.now()) {
  if (typeof input.actorId !== "string" || !input.actorId) throw new Error("Use your own Office actorId.");
  const agent = getAgent(input.actorId);
  if (!agent || agent.archived) throw new Error("Choose an active Office agent.");
  const department = agent.projectId ?? "open-workspace";
  if (input.scope !== "company" && input.scope !== "department") throw new Error("Choose the company or department Library.");
  if (input.departmentId !== undefined && (input.scope !== "department" || input.departmentId !== department)) {
    throw new Error("Only members of a department can manage its Library.");
  }
  const action = input.action;
  if (!Object.hasOwn(methods, action)) throw new Error("Choose a Library operation.");
  const hasItem = ["download", "replace", "delete"].includes(action);
  if (hasItem ? typeof input.entryId !== "string" || !uuid.test(input.entryId) : input.entryId !== undefined) {
    throw new Error(hasItem ? "Choose an existing Library entry ID." : "This operation uses the Library collection.");
  }
  const path = input.scope === "company" ? "/api/office/company-library" : "/api/office/department-library/" + department;
  const resource = path + (hasItem ? "/" + input.entryId : "");
  const method = methods[action];
  const expiresAt = now + ttl;
  const claims = Buffer.from(JSON.stringify({ method, resource, expiresAt })).toString("base64url");
  const origin = "http://127.0.0.1:" + port;
  return { url: origin + resource, method, headers: { [header]: claims + "." + signature(secret, claims),
    ...(method !== "GET" ? { Origin: origin } : {}) }, expiresAt };
}

function allowsLibraryAccess(req, secret, now = Date.now()) {
  const grant = req.headers[header];
  if (!secret || typeof grant !== "string" || grant.length > 1024 ||
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) ||
      req.headers.host !== "127.0.0.1:" + req.socket.localPort) return false;
  const parts = grant.match(/^([\w-]+)\.([\w-]{43})$/);
  if (!parts || !timingSafeEqual(Buffer.from(parts[2]), Buffer.from(signature(secret, parts[1])))) return false;
  try {
    const { resource, method, expiresAt } = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    return expiresAt > now && expiresAt <= now + ttl &&
      method === req.method && resource === req.url.split("?")[0];
  } catch { return false; }
}

module.exports = { allowsLibraryAccess, libraryAccess };
