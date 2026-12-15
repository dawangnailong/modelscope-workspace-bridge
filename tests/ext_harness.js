// IDE-only extension service-worker harness (Node, no dependencies).
// Spins up a mock relay HTTP server and verifies background.js long-polls it,
// forwards jobs to the open -proxy-8090 tab, posts results back, and never
// touches cookies.
const fs = require("fs");
const http = require("http");
const path = require("path");
const vm = require("vm");

const TOKEN = "ide-test-token";
const job = { id: "job-1", action: "term_sessions", args: {} };
let polls = 0;
let jobSent = false;
const results = [];
const authHeaders = [];
const sentToTab = [];

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url.startsWith("/ext/next")) {
    authHeaders.push(req.headers["x-relay-token"]);
    if (req.headers["x-relay-token"] === "bad-token") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "relay_token_invalid" }));
      return;
    }
    polls += 1;
    if (polls === 1) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (!jobSent) {
      jobSent = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(job));
      return;
    }
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === "POST" && req.url === "/ext/result") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      results.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

let listener = null;
const store = {
  config: { relayUrl: "", relayToken: TOKEN },
};
const TABS = [
  {
    id: 42,
    url: "https://www.modelscope.cn/code/workspace?type=running",
  },
];

global.chrome = {
  storage: {
    local: {
      get: async () => ({ config: store.config }),
      set: async (obj) => { Object.assign(store, obj); },
    },
  },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
  alarms: { create() {}, onAlarm: { addListener() {} } },
  tabs: {
    query: async () => TABS,
    sendMessage: async (tabId, message) => {
      sentToTab.push({ tabId, message });
      return { ok: true, result: { sessions: [] } };
    },
  },
  runtime: {
    getURL: (p) => "chrome-extension://test/" + p,
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    onMessage: { addListener(fn) { listener = fn; } },
  },
};

const send = (msg) => new Promise((resolve) => listener(msg, null, resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;

function check(name, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + name + (cond || !extra ? "" : "  " + String(extra).slice(0, 300)));
  if (!cond) failed += 1;
}

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  store.config.relayUrl = `http://127.0.0.1:${port}`;

  const extDir = path.resolve(__dirname, "..", "extension");
  vm.runInThisContext(fs.readFileSync(path.join(extDir, "background.js"), "utf8"), { filename: "background.js" });

  // 1. manifest hardening: no cookie permission, scripts scoped to the web-IDE iframe
  for (const name of ["manifest.json", "manifest.firefox.json"]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, name), "utf8"));
    check(`${name}: no cookies permission`, !(manifest.permissions || []).includes("cookies"), manifest.permissions);
    const matches = (manifest.content_scripts || []).flatMap((c) => c.matches || []);
    check(`${name}: only workspace web-IDE iframe matched`, matches.length > 0 && matches.every((m) => m.startsWith("https://www.modelscope.cn/notebook/main.html")), matches);
    check(`${name}: no gateway host permission`, !(manifest.host_permissions || []).some((h) => h.includes("aliyun.com")), manifest.host_permissions);
    const js = (manifest.content_scripts || []).flatMap((c) => c.js || []);
    check(`${name}: main-world inject + isolated content`, js.includes("workspace_inject.js") && js.includes("workspace_content.js"), js);
    const inject = (manifest.content_scripts || []).find((c) => (c.js || []).includes("workspace_inject.js"));
    check(`${name}: inject runs in MAIN world`, inject && inject.world === "MAIN", inject);
  }

  // 2. initial poll (204) then job dispatch + result
  for (let i = 0; i < 60 && results.length === 0; i++) await sleep(50);
  check("polled relay with relay token", authHeaders.length >= 1 && authHeaders[0] === TOKEN, authHeaders);
  check("job forwarded to workspace tab", sentToTab.length === 1 && sentToTab[0].tabId === 42 && sentToTab[0].message.job.id === "job-1", JSON.stringify(sentToTab));
  check("result posted to relay", results.length === 1 && results[0].id === "job-1" && results[0].ok === true && JSON.stringify(results[0].result) === JSON.stringify({ sessions: [] }), JSON.stringify(results));

  const s1 = await send({ type: "get_state" });
  check("state reports operator connected", s1.state.operator.connected === true && s1.state.relay.ok === true, JSON.stringify(s1.state));
  check("state exposes no cookie fields", !("cookies" in s1.state) && !("adapter" in s1.state), JSON.stringify(s1.state));

  // 3. bad relay token marks relay unhealthy and operator disconnected
  await send({ type: "set_config", config: { relayToken: "bad-token" } });
  await sleep(800);
  const s2 = await send({ type: "get_state" });
  check("401 marks relay unhealthy", s2.state.relay.ok === false && /401/.test(s2.state.relay.error), JSON.stringify(s2.state.relay));
  check("401 disconnects operator", s2.state.operator.connected === false, JSON.stringify(s2.state.operator));

  // 4. restoring the token recovers
  await send({ type: "set_config", config: { relayToken: TOKEN } });
  await sleep(800);
  const s3 = await send({ type: "get_state" });
  check("recovers after config fix", s3.state.relay.ok === true && s3.state.operator.connected === true, JSON.stringify(s3.state));

  if (failed) {
    console.log("FAILED: " + failed);
    server.close();
    process.exit(1);
  }
  console.log("all extension checks passed");
  server.close();
  process.exit(0);
})().catch((err) => {
  console.error("harness error:", err);
  process.exit(1);
});
