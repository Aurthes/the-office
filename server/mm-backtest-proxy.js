const http = require("node:http");

const root = "/mm-backtest/";
const setup = new Map([
  ["", "/interactive/"], ["setup.js", "/interactive/setup.js"],
  ["interactive/plugins", "/interactive/plugins"], ["interactive/config", "/interactive/config"],
  ["status", "/status"], ["catalog", "/catalog"], ["start", "/start"], ["cancel", "/cancel"],
]);
const viewer = /^run\/(mm-[a-f0-9]{32})\/(ui\.js|launcher|state|command)?$/;
const previous = /^(?:idle|mm-[a-f0-9]{32})$/;
const fail = status => { throw Object.assign(new Error("Backtest request failed"), { status }); };

function relayPort(status) {
  if (status.state !== "running" || !/^mm-[a-f0-9]{32}$/.test(status.id)) return null;
  const match = /^http:\/\/127\.0\.0\.1:(\d{5})\/$/.exec(status.url);
  const port = Number(match?.[1]);
  return port >= 49152 && port <= 65535 ? port : null; // macOS ephemeral relay
}

async function read(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) fail(413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Never forward Office headers, cookies, redirects or client-supplied destinations.
function local(port, path, signal, body, prior) {
  const headers = {};
  if (body) {
    headers.Origin = "http://127.0.0.1:" + port;
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = body.length;
    if (prior) headers["X-Previous-Run"] = prior;
  }
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1", port, path, signal, headers, method: body ? "POST" : "GET",
    }, resolve);
    request.on("error", reject);
    request.end(body);
  });
}

async function json(response) {
  const data = await read(response, 1024 * 1024);
  if (response.statusCode !== 200) fail(502);
  return JSON.parse(data.toString());
}

// The loopback clients use absolute API paths and check their navigation targets.
// Adapt only those sites. Reject changed client contracts instead of sending the phone to localhost.
function adaptScript(script, isViewer) {
  function change(pattern, replacement) {
    const next = script.replace(pattern, replacement);
    if (next === script) fail(502);
    script = next;
  }
  if (isViewer) {
    change('fetch("/launcher"', 'fetch("launcher"');
    change(/const launcherURLs=new Set\(\[.*?\]\);/, 'const launcherURLs=new Set(["/mm-backtest/"]);');
  } else {
    change(/fetch\(\s*url,/, 'fetch("/mm-backtest" + url,');
    change('/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.test(s.url)', 's.url === "/mm-backtest/run/" + s.id + "/"');
  }
  return script;
}

async function serve(req, res, setupPort) {
  if (req.url.length > 8192) fail(414);
  if (!["GET", "POST"].includes(req.method)) fail(405);
  if (req.url === "/mm-backtest" && req.method === "GET") {
    res.writeHead(308, { Location: root }).end();
    return;
  }
  const [route, query = ""] = req.url.slice(root.length).split(/\?(.*)/s);
  const run = viewer.exec(route);
  const path = run ? "/" + (run[2] || "") : setup.get(route);
  if (!path) fail(404);
  if (query && !["/catalog", "/interactive/config", "/state"].includes(path)) fail(400);
  if (path === "/interactive/config" && !/^id=mm-[a-f0-9]{32}$/.test(query)) fail(400);
  const post = ["/command", "/start", "/cancel"].includes(path);
  if (post !== (req.method === "POST")) fail(405);
  let body, prior;
  if (post) {
    // The outer proxy boundary has already checked the public HTTPS host.
    if (req.headers.origin !== "https://" + req.headers.host ||
        req.headers["content-type"] !== "application/json" ||
        (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) fail(403);
    const limit = run ? 4096 : 16384;
    if (Number(req.headers["content-length"]) > limit) fail(413);
    if (path === "/start") {
      prior = req.headers["x-previous-run"];
      if (!previous.test(prior)) fail(400);
    }
    body = await read(req, limit);
    if (!body.length) fail(400);
  }

  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(path === "/catalog" ? 25000 : 12000)]);
  let port = setupPort;
  if (run) {
    const active = await json(await local(setupPort, "/status", signal));
    port = relayPort(active);
    if (!port || active.id !== run[1]) fail(409);
  }
  const reply = await local(port, path + (query ? "?" + query : ""), signal, body, prior);
  if (reply.statusCode !== 200) {
    reply.resume();
    fail(reply.statusCode >= 400 ? reply.statusCode : 502);
  }
  if (path.endsWith(".js")) {
    const script = adaptScript((await read(reply, 2 * 1024 * 1024)).toString(), !!run);
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.end(script);
    return;
  }
  res.setHeader("Content-Type", path.endsWith("/") ? "text/html; charset=utf-8" : "application/json");
  if (path === "/launcher") {
    const info = await json(reply);
    if (info.id !== run[1]) fail(409);
    res.end(JSON.stringify({ ...info, url: root }));
  } else if ((post && !run) || path === "/status") {
    const status = await json(reply);
    status.url = relayPort(status) ? root + "run/" + status.id + "/" : null;
    res.end(JSON.stringify(status));
  } else {
    reply.on("error", () => res.destroy());
    reply.pipe(res);
  }
}

function createMmBacktestProxy(setupPort = 14000) {
  return (req, res) => {
    if (req.url !== "/mm-backtest" && !req.url.startsWith(root)) return false;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    serve(req, res, setupPort).catch(error => {
      if (res.headersSent) return res.destroy();
      res.writeHead(error.status || 502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(error.status === 409 ? "回测已切换或结束，请返回交互回测首页。" : "交互回测请求失败");
    });
    return true;
  };
}
module.exports = { createMmBacktestProxy };
