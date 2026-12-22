import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createMmBacktestProxy } from "./mm-backtest-proxy.js";
import { createProxyBoundary } from "./proxy-boundary.js";

const id = "mm-" + "a".repeat(32);
const origin = "https://office.example";
const token = "test".repeat(12);

async function listen(t, handler, high = false) {
  const server = createServer(handler);
  t.after(() => server.close());
  for (let attempt = 0; attempt < 32; attempt++) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    if (!high || server.address().port >= 49152) return server.address().port;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error("No ephemeral relay port");
}

test("Office boundary, fixed routes, run identity and loopback control contract", async t => {
  const calls = [];
  let status = { state: "idle" };
  async function upstream(req, res) {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, headers: req.headers, body });
    const replies = {
      "/interactive/": "<script src=\"setup.js\"></script>",
      "/interactive/setup.js": 'fetch(url, {}); if (/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.test(s.url)) show()',
      "/ui.js": 'const launcherURLs=new Set(["http://127.0.0.1:14000/"]);fetch("/launcher",{})',
      "/launcher": JSON.stringify({ id, url: "http://127.0.0.1:14000/interactive/" }),
    };
    res.setHeader("Set-Cookie", "upstream=value");
    res.end(replies[req.url] || JSON.stringify(status));
  }
  const setup = await listen(t, upstream);
  const relay = await listen(t, upstream, true);
  const proxy = createMmBacktestProxy(setup);
  const boundary = createProxyBoundary({ token, publicOrigins: [origin], required: true });
  const office = await listen(t, (req, res) => {
    const denied = boundary(req);
    if (denied) return res.writeHead(denied).end();
    if (!proxy(req, res)) res.writeHead(404).end();
  });
  const root = "http://127.0.0.1:" + office + "/mm-backtest/";
  const headers = { "x-office-proxy-token": token, cookie: "test=value", authorization: "private" };
  const get = path => fetch(root + path, { headers });
  const post = (path, extra = {}, body = "{}") => fetch(root + path, {
    method: "POST", headers: { ...headers, origin, "content-type": "application/json", ...extra }, body,
  });
  // Node fetch sets Host itself. Use an HTTPS origin matching this listener for POSTs.
  const localOrigin = "https://127.0.0.1:" + office;
  const start = { origin: localOrigin, "x-previous-run": "idle" };
  assert.equal((await fetch(root)).status, 401);
  assert.equal((await get("start")).status, 405);
  assert.equal((await post("cancel", { origin: localOrigin, "content-type": "text/plain" })).status, 403);
  assert.equal((await post("start", { ...start, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await get("run/12345/")).status, 404);
  assert.equal((await post("start", { ...start, origin: "" })).status, 403);
  assert.equal((await post("start", { ...start, origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await post("start", { origin: localOrigin })).status, 400);
  assert.equal((await post("start", start, "a".repeat(16385))).status, 413);
  assert.equal((await post("status", start)).status, 405);
  assert.equal(calls.length, 0);
  const page = await get("");
  assert.equal(page.headers.get("set-cookie"), null);
  assert.match(await page.text(), /setup\.js/);
  assert.equal(calls.at(-1).path, "/interactive/");
  assert.match(await (await get("setup.js")).text(), /fetch\("\/mm-backtest" \+ url/);
  status = { id, state: "running", url: "http://127.0.0.1:" + relay + "/" };
  const run = "run/" + id + "/";
  assert.equal((await (await post("start", start)).json()).url, "/mm-backtest/" + run);
  assert.equal(calls.at(-1).headers["x-previous-run"], "idle");
  assert.equal(calls.at(-1).headers.origin, "http://127.0.0.1:" + setup);
  assert.match(await (await get(run + "ui.js")).text(), /fetch\("launcher"/);
  assert.equal((await (await get(run + "launcher")).json()).url, "/mm-backtest/");
  await get(run + "state?symbol=X&page=0&after=4");
  assert.equal(calls.at(-1).path, "/state?symbol=X&page=0&after=4");
  assert.equal((await post(run + "command", { origin: localOrigin }, '{"op":"pause"}')).status, 200);
  assert.equal(calls.at(-1).body, '{"op":"pause"}');
  assert.equal(calls.at(-1).headers.origin, "http://127.0.0.1:" + relay);
  for (const change of [{ id: "mm-" + "b".repeat(32) }, { state: "finished" },
    { url: "http://127.0.0.1:3033/" }, { url: "http://example.org:50100/" }]) {
    const saved = status;
    status = { ...status, ...change };
    assert.equal((await post(run + "command", { origin: localOrigin })).status, 409);
    status = saved;
  }
  assert.equal(calls.filter(c => c.path === "/command").length, 1);
  for (const call of calls) for (const key of ["x-office-proxy-token", "cookie", "authorization"])
    assert.equal(call.headers[key], undefined);
});
