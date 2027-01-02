"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID, createHash } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { documentInfo } = require("../src/lib/office/library-document");
const { HTML_POLICY } = require("./codex-session-assets");
const WebSocket = require("ws");
const { loadUpstreamGatewaySettings } = require("./studio-settings");

const MiB = 1024 * 1024;
const IMAGE_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const departmentId = id => id === "open-workspace" || UUID.test(id);
const companyFolder = "company";
const companyRoute = /^\/api\/office\/company-library(?:\/([^/]+))?$/;
const route = /^\/api\/office\/department-library\/([^/]+)(?:\/([^/]+))?$/;
const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const missing = () => fail(404, "Library entry unavailable.");
const invalid = () => fail(400, "Invalid library entry.");
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const contentPath = (folder, entry) => path.join(folder, entry.id, entry.generation ? "content-" + entry.generation : "content");

function managedDepartments() {
  return new Promise((resolve, reject) => {
    const { url, token, adapterType } = loadUpstreamGatewaySettings();
    const endpoint = new URL(url);
    if (process.env.CLAW3D_CODEX_GATEWAY !== "1" || adapterType !== "openclaw" || !token ||
        !["ws:", "wss:"].includes(endpoint.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) {
      reject(new Error("Managed Office Gateway unavailable")); return;
    }
    const ws = new WebSocket(endpoint, { maxPayload: 1024 * 1024, handshakeTimeout: 4000, followRedirects: false });
    const timer = setTimeout(() => finish(new Error("Department lookup timed out")), 5000);
    let settled = false;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      if (error) reject(error); else resolve(result);
    }
    const send = (id, method, params = {}) => ws.send(JSON.stringify({ type: "req", id, method, params }));
    ws.once("open", () => send("1", "connect", { auth: { token } }));
    ws.on("error", finish);
    ws.on("close", () => finish(new Error("Department lookup closed")));
    ws.on("message", raw => {
      try {
        const frame = JSON.parse(raw.toString());
        if (frame.type !== "res") return;
        if (!frame.ok) return finish(new Error("Department lookup failed"));
        if (frame.id === "1" && frame.payload?.server?.version === "office-codex-1") send("2", "office.snapshot");
        else if (frame.id === "2" && Array.isArray(frame.payload?.projects)) {
          finish(null, new Set(["open-workspace", ...frame.payload.projects.map(project => project.id)]));
        } else finish(new Error("Unexpected Office Gateway response"));
      } catch (error) { finish(error); }
    });
  });
}

function directory(file, create = false) {
  if (create) fs.mkdirSync(file, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(file).isDirectory()) throw new Error("Invalid library directory");
  return file;
}
function regular(file) {
  const fd = fs.openSync(file, readFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("Invalid library file");
    return { fd, size: stat.size };
  } catch (error) { fs.closeSync(fd); throw error; }
}
function displayName(value) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 240 ||
      /[\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]/.test(value) ||
      Buffer.from(value).toString() !== value || [".", ".."].includes(value.trim())) invalid();
  return value.trim();
}
function externalLink(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\x00-\x20\x7f]/.test(value)) invalid();
  let url;
  try { url = new URL(value); } catch { invalid(); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > 2048) invalid();
  return url.href;
}
function rowAt(folder, id) {
  const { fd, size } = regular(path.join(directory(path.join(folder, id)), "entry.json"));
  try {
    if (size > 8192) throw new Error("Oversized library record");
    const entry = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (entry.id !== id || typeof entry.createdAt !== "string") throw new Error("Invalid library record");
    const fields = { id, name: displayName(entry.name), createdAt: entry.createdAt };
    if (entry.kind === "link") return { ...fields, kind: "link", url: externalLink(entry.url) };
    if (entry.kind === "file" && Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= 20 * MiB &&
        (entry.generation === undefined || (typeof entry.generation === "string" && UUID.test(entry.generation)))) {
      return { ...fields, kind: "file", size: entry.size, ...(typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256) ? {sha256:entry.sha256} : {}),
        ...(entry.generation ? { generation: entry.generation } : {}) };
    }
    throw new Error("Invalid library record");
  } finally { fs.closeSync(fd); }
}

function createDepartmentLibrary({
  root = path.resolve(process.env.CLAW3D_DATA_DIR || path.join(os.homedir(), ".local/share/claw3d"), "department-library"),
  lookupDepartments = managedDepartments, companyEnabled = process.env.CLAW3D_CODEX_GATEWAY === "1", maxFile = 20 * MiB, maxTotal = 512 * MiB, maxEntries = 1024,
} = {}) {
  let initialized = false;
  let lookup;
  let writes = 0;
  // One owner process, with uploads outside this short per-department commit lane.
  // Dedup check + publish and delete must share one order; no global upload lock.
  const mutations = new Map(), legacyHashes = new Map();
  function mutate(folder, operation) {
    const lane=mutations.get(folder)||{tail:Promise.resolve(),pending:0};
    if(lane.pending>=8)fail(429,"Library changes are busy. Try again shortly.");
    lane.pending++;
    const result=lane.tail.catch(()=>{}).then(operation);
    lane.tail=result;mutations.set(folder,lane);
    void result.finally(()=>{if(--lane.pending===0)mutations.delete(folder);}).catch(()=>{});
    return result;
  }
  async function fileHash(folder,entry) {
    if(entry.sha256)return entry.sha256;
    const key=folder+'/'+entry.id;
    if(!legacyHashes.has(key)) {
      const pending=(async()=>{
        const file=regular(contentPath(folder,entry));
        if(file.size!==entry.size){fs.closeSync(file.fd);missing();}
        const hash=createHash('sha256');
        for await(const chunk of fs.createReadStream(null,{fd:file.fd}))hash.update(chunk);
        return hash.digest('hex');
      })();
      legacyHashes.set(key,pending);
      void pending.catch(()=>legacyHashes.delete(key));
    }
    return legacyHashes.get(key);
  }
  function capacity(entry, previous) {
    let count=0,occupied=0;
    for(const department of folders())for(const row of entries(department)){count++;if(row.kind==='file')occupied+=row.size;}
    if((!previous && count>=maxEntries)||occupied-(previous?.size ?? 0)+(entry.kind==='file'?entry.size:0)>maxTotal)fail(507,"Library storage is full.");
  }
  async function remove(folder,id) {
    return mutate(folder,async()=>{
      const target=path.join(folder,id),discard=path.join(folder,'.deleted-'+id);
      try { rowAt(directory(folder),id); }
      catch(error){if(error.code!=='ENOENT')throw error;}
      if(fs.existsSync(target))fs.renameSync(target,discard);
      legacyHashes.delete(folder+'/'+id);
      try {await fs.promises.rm(discard,{recursive:true,force:true});return {deleted:true,id};}
      catch {return {deleted:true,id,cleanupPending:true};}
    });
  }
  function authorize(id) {
    lookup ||= Promise.resolve().then(lookupDepartments).finally(() => { lookup = undefined; });
    return lookup.then(ids => { if (!ids.has(id)) fail(404, "Department unavailable."); });
  }
  function json(res, status, body) {
    res.writeHead(status, { ...noStore, "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }
  function *folders() {
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
      if (item.isDirectory() && (departmentId(item.name) || (companyEnabled && item.name === companyFolder))) yield path.join(root, item.name);
    }
  }
  function describeFile(folder, { generation, ...entry }, openedFile) {
    if(entry.kind !== 'file')return entry;
    let file;
    try { file=openedFile || regular(contentPath(folder,{ ...entry, generation }));if(file.size!==entry.size||file.size>maxFile)return entry;
      const bytes=Buffer.alloc(Math.min(file.size,65536));fs.readSync(file.fd,bytes,0,bytes.length,0);
      return {...entry,...documentInfo(entry.name,bytes.toString('utf8'))};
    }catch{return entry;}finally{if(file&&!openedFile)fs.closeSync(file.fd);}
  }
  function initialize() {
    directory(root, true);
    if (initialized) return;
    for (const folder of folders()) {
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        if (item.isDirectory() && ((item.name.startsWith(".pending-") || item.name.startsWith(".deleted-")) && UUID.test(item.name.slice(9)))) {
          try { fs.rmSync(path.join(folder, item.name), { recursive: true, force: true }); } catch { /* A deleted entry remains inaccessible; next restart/retry can finish cleanup. */ }
        }
      }
    }
    initialized = true;
  }
  function *entries(folder) {
    try { directory(folder); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      if (item.isDirectory() && UUID.test(item.name)) yield rowAt(folder, item.name);
    }
  }
  async function save(req, folder, url, replacementId) {
    const contentType = req.headers["content-type"];
    const isFile = contentType === "application/octet-stream";
    if (!isFile && (replacementId || contentType !== "application/json")) fail(415, "Unsupported library upload.");
    const limit = isFile ? maxFile : 8192;
    const length = req.headers["content-length"];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit)) fail(413, "File or link is too large.");
    const name = isFile && !replacementId ? displayName(url.searchParams.get("name")) : null;
    const reservation = isFile ? Number(length ?? limit) : 0;
    if (writes >= 3) fail(429, "Library uploads are busy. Try again shortly.");
    writes++;
    const id = randomUUID(), staging = path.join(folder, ".pending-" + id);
    let handle, created = false;
    try {
      directory(folder, true);
      fs.mkdirSync(staging, { mode: 0o700 }); created = true;
      if (isFile) handle = await fs.promises.open(path.join(staging, "content"), "wx", 0o600);
      let size = 0;
      const hash = isFile ? createHash("sha256") : null;
      const chunks = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit || (isFile && size > reservation)) fail(413, "File or link is too large.");
        if (handle) { hash.update(chunk); await handle.writeFile(chunk); } else chunks.push(chunk);
      }
      if (!req.complete) invalid();
      if (handle) { await handle.sync(); await handle.close(); handle = null; }
      const createdAt = new Date().toISOString();
      let entry;
      if (isFile) entry = { id, name, kind: "file", size, sha256:hash.digest("hex"), createdAt };
      else {
        let input;
        try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); } catch { invalid(); }
        const link = externalLink(input?.url);
        entry = { id, name: displayName(input?.name || new URL(link).hostname), kind: "link", url: link, createdAt };
      }
      return await mutate(folder,async()=>{
        if (replacementId) {
          let previous;
          try { previous = rowAt(folder, replacementId); }
          catch (error) { if (error.code === "ENOENT") missing(); throw error; }
          if (previous.kind !== "file") missing();
          if (previous.sha256 === entry.sha256) return { entry: describeFile(folder, previous), alreadySaved: true };
          const updated = { ...previous, size: entry.size, sha256: entry.sha256, generation: id };
          capacity(updated, previous);
          const metadata = path.join(staging, "entry.json");
          fs.writeFileSync(metadata, JSON.stringify(updated), { flag: "wx", mode: 0o600, flush: true });
          const next = contentPath(folder, updated);
          fs.renameSync(path.join(staging, "content"), next);
          // Readers open the selected generation before yielding. Publishing
          // its metadata is the single point at which new readers switch.
          try { fs.renameSync(metadata, path.join(folder, replacementId, "entry.json")); }
          catch (error) { try { fs.unlinkSync(next); } catch {} throw error; }
          legacyHashes.delete(folder + "/" + replacementId);
          try { fs.unlinkSync(contentPath(folder, previous)); } catch {}
          return { entry: describeFile(folder, updated), alreadySaved: false };
        }
        for(const existing of entries(folder)) {
          if(existing.kind!==entry.kind)continue;
          const equal=entry.kind==='link'?existing.url===entry.url:existing.size===entry.size&&await fileHash(folder,existing)===entry.sha256;
          if(equal)return {entry:describeFile(folder,existing),alreadySaved:true};
        }
        // Capacity is checked after dedup, so a full Library can still return an existing copy.
        capacity(entry);
        fs.writeFileSync(path.join(staging, "entry.json"), JSON.stringify(entry), { flag: "wx", mode: 0o600, flush: true });
        fs.renameSync(staging, path.join(folder, id));
        return {entry:describeFile(folder,entry),alreadySaved:false};
      });
    } finally {
      try {
        if (handle) await handle.close();
      } finally {
        writes--;
        if (created) fs.rmSync(staging, { recursive: true, force: true });
      }
    }
  }
  async function serve(req, res, url, department, id) {
    if ((department === null ? !companyEnabled : !departmentId(department)) || (id && !UUID.test(id))) missing();
    if (req.method !== "GET" && (id ? !["PUT", "DELETE"].includes(req.method) : req.method !== "POST")) fail(405, "Method not allowed.");
    // Studio's proxy and access gates authenticate the request before this handler.
    // Their Origin policy rejects mismatches. The write additionally requires Origin.
    if (["POST","PUT","DELETE"].includes(req.method) && !req.headers.origin) fail(403, "Library writes must come from this Office.");
    if (department !== null) await authorize(department);
    initialize();
    const folder = path.join(root, department ?? companyFolder);
    if (req.method === "POST") { const result=await save(req,folder,url);return json(res,result.alreadySaved?200:201,result); }
    if (req.method === "PUT") return json(res,200,await save(req,folder,url,id));
    if (req.method === "DELETE") return json(res,200,await remove(folder,id));
    if (!id) return json(res, 200, { entries: [...entries(folder)].map(entry=>describeFile(folder,entry)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
    let file, entry;
    try {
      entry = rowAt(directory(folder), id);
      if (entry.kind !== "file") missing();
      file = regular(contentPath(folder, entry));
    } catch (error) { if (error.code === "ENOENT" || error.code === "ELOOP") missing(); throw error; }
    if (file.size !== entry.size) { fs.closeSync(file.fd); missing(); }
    const info=describeFile(folder,entry,file);
    if(url.searchParams.get('format')==='json') {
      try {if(!["html","markdown","text"].includes(info.previewKind))fail(415,'Preview unavailable for this file. Download it instead.');
        const bytes=await new Promise((resolve,reject)=>fs.readFile(file.fd,(error,bytes)=>error?reject(error):resolve(bytes)));if(bytes.length!==entry.size)missing();
        return json(res,200,{content:bytes.toString('utf8'),assets:[],kind:info.previewKind,title:info.title||entry.name});
      }finally{fs.closeSync(file.fd);}
    }
    if(url.searchParams.get('preview')==='1') {
      if(info.previewKind==='html') {
        res.writeHead(200,{...noStore,'Content-Type':'text/html; charset=utf-8','Content-Length':file.size,'Content-Security-Policy':HTML_POLICY});
        await pipeline(fs.createReadStream(null,{fd:file.fd}),res);return;
      }
      if(info.previewKind==='image') {
        const mime = IMAGE_MIME[entry.name.toLowerCase().split('.').pop()];
        if(mime) {
          res.writeHead(200,{...noStore,'Content-Type':mime,'Content-Length':file.size,'Content-Security-Policy':'sandbox'});
          await pipeline(fs.createReadStream(null,{fd:file.fd}),res);return;
        }
      }
      fs.closeSync(file.fd);fail(415,'Preview unavailable for this file.');
    }
    const name = encodeURIComponent(entry.name).replace(/['()*]/g, char => "%" + char.charCodeAt(0).toString(16));
    res.writeHead(200, { ...noStore, "Content-Type": "application/octet-stream", "Content-Length": file.size,
      "Content-Disposition": "attachment; filename*=UTF-8''" + name, "Content-Security-Policy": "sandbox" });
    await pipeline(fs.createReadStream(null, { fd: file.fd }), res);
  }
  return (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const match = route.exec(url.pathname);
    const company = match ? null : companyRoute.exec(url.pathname);
    if (!match && !company) return false;
    void serve(req, res, url, match ? match[1] : null, match ? match[2] : company[1]).catch(error => {
      if (res.headersSent || res.destroyed) return;
      req.resume();
      json(res, error.status || 503, { error: error.status ? error.message : "Department library unavailable. Try again." });
    });
    return true;
  };
}

module.exports = { createDepartmentLibrary };
