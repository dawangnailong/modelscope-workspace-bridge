const fs = require("fs");
const vm = require("vm");

const RELAY = process.env.RELAY_URL || "http://127.0.0.1:8790";
const TOKEN = process.env.TOKEN || "bridge-token";
const store = {
  config: { mode: "bridge", relayUrl: RELAY, relayToken: TOKEN, instance: "2509763", idePort: "8090", gatewayOverride: "" },
};
let listener = null;
let notification = null;

const cookies = [
  {
    name: "sess",
    value: "abc",
    domain: ".dsw-gateway-cn-hangzhou.data.aliyun.com",
    path: "/",
    secure: true,
    hostOnly: false,
    expirationDate: Date.now() / 1000 + 3600,
  },
];

global.chrome = {
  storage: {
    local: {
      get: async () => ({ config: store.config }),
      set: async (obj) => { Object.assign(store, obj); },
    },
    onChanged: { addListener() {} },
  },
  cookies: { getAll: async () => cookies, onChanged: { addListener() {} } },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
  notifications: { create(id, opts) { notification = { id, opts }; } },
  alarms: { create() {}, onAlarm: { addListener() {} } },
  tabs: {
    query: async () => [],
    sendMessage: async () => { throw new Error("no tab"); },
  },
  runtime: {
    getURL: (p) => "chrome-extension://test/" + p,
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    onMessage: { addListener(fn) { listener = fn; } },
  },
};

vm.runInThisContext(
  fs.readFileSync(require("path").resolve(__dirname, "..", "extension", "background.js"), "utf8"),
  { filename: "background.js" }
);

const send = (msg) => new Promise((resolve) => listener(msg, null, resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;

function check(name, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + name + (cond || !extra ? "" : "  " + String(extra).slice(0, 300)));
  if (!cond) failed += 1;
}

(async () => {
  await sleep(600);

  const r1 = await send({
    type: "page_report",
    report: {
      href: "https://www.modelscope.cn/code/workspace",
      origin: "https://www.modelscope.cn",
      maas: "2.13.196",
      apiShapeOk: true,
      gatewayHosts: ["2509763-proxy-9889.dsw-gateway-cn-hangzhou.data.aliyun.com"],
    },
  });
  check("adapter ok on known maas", r1.state.adapter.status === "ok", JSON.stringify(r1.state.adapter));
  check(
    "gateway base rewritten to 9806",
    r1.state.gatewayBase === "https://2509763-proxy-9806.dsw-gateway-cn-hangzhou.data.aliyun.com",
    r1.state.gatewayBase
  );
  check("relay connected", r1.state.relay.ok === true, JSON.stringify(r1.state.relay));
  check("cookies counted", r1.state.cookies === 1, String(r1.state.cookies));

  const rc = await send({ type: "set_config", config: { gatewayOverride: "http://127.0.0.1:8791" } });
  check("gateway override wins", rc.state.gatewayBase === "http://127.0.0.1:8791", rc.state.gatewayBase);

  const exec = await fetch(RELAY + "/v1/exec", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN },
    body: JSON.stringify({ command: "echo hi" }),
  });
  const execBody = await exec.json();
  check("exec through relay", exec.status === 200 && /ran: echo hi/.test(JSON.stringify(execBody)), JSON.stringify(execBody));

  const back = await send({ type: "set_config", config: { gatewayOverride: "" } });
  check("gateway override cleared", back.state.gatewayBase.indexOf("-proxy-9806.dsw-gateway-") !== -1, back.state.gatewayBase);

  const r2 = await send({
    type: "page_report",
    report: {
      href: "https://www.modelscope.cn/code/workspace",
      origin: "https://www.modelscope.cn",
      maas: "2.14.0",
      apiShapeOk: true,
      gatewayHosts: ["2509763-proxy-9889.dsw-gateway-cn-hangzhou.data.aliyun.com"],
    },
  });
  check("adapter outdated on new maas", r2.state.adapter.status === "outdated", JSON.stringify(r2.state.adapter));
  check("notification raised", notification && notification.id === "adapter-outdated", JSON.stringify(notification));

  const refused = await fetch(RELAY + "/v1/exec", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN },
    body: JSON.stringify({ command: "echo hi" }),
  });
  const refusedBody = await refused.json();
  check("relay refuses after drift", refused.status === 503 && refusedBody.error === "adapter_not_ready", JSON.stringify(refusedBody));

  if (failed) {
    console.log("FAILED: " + failed);
    process.exit(1);
  }
  console.log("all extension checks passed");
})().catch((err) => {
  console.error("harness error:", err);
  process.exit(1);
});
