// Isolated-world content script: collects frontend signals and forwards them
// to the service worker. No cookies are touched here.
(() => {
  const api = globalThis.browser || globalThis.chrome;
  const TAG = "wmc-bridge";
  const MAAS_RE = /\/sail-web\/maas\/(\d+\.\d+\.\d+)\//;
  const GATEWAY_RE = /^(\d+)-proxy-(\d+)\.dsw-gateway-cn-hangzhou\.data\.aliyun\.com$/;

  const report = {
    href: location.href,
    origin: location.origin,
    maas: null,
    apiShapeOk: null,
    jupyterlabUrl: null,
    gatewayHosts: [],
  };
  let scheduled = false;
  let lastHref = location.href;

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      try {
        api.runtime.sendMessage({ type: "page_report", report: { ...report } });
      } catch {
        /* extension context invalidated */
      }
    }, 300);
  }

  function scan() {
    if (!report.maas) {
      const sources = [];
      for (const script of Array.from(document.scripts || [])) {
        if (script.src) sources.push(script.src);
      }
      const resources = (performance.getEntriesByType && performance.getEntriesByType("resource")) || [];
      for (const entry of resources) sources.push(entry.name);
      for (const url of sources) {
        const match = url.match(MAAS_RE);
        if (match) {
          report.maas = match[1];
          break;
        }
      }
    }

    const hosts = new Set(report.gatewayHosts);
    try {
      for (const frame of Array.from(document.querySelectorAll("iframe"))) {
        try {
          const parsed = new URL(frame.src, location.href);
          if (GATEWAY_RE.test(parsed.host)) hosts.add(parsed.host);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    const entries = (performance.getEntriesByType && performance.getEntriesByType("resource")) || [];
    for (const entry of entries) {
      try {
        const parsed = new URL(entry.name);
        if (GATEWAY_RE.test(parsed.host)) hosts.add(parsed.host);
      } catch {
        /* ignore */
      }
    }
    report.gatewayHosts = Array.from(hosts);
    if (location.href !== lastHref) {
      lastHref = location.href;
      report.href = lastHref;
      report.origin = location.origin;
    }
    schedule();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== TAG || data.kind !== "paid-get") return;
    report.apiShapeOk = typeof data.shapeOk === "boolean" ? data.shapeOk : null;
    if (data.jupyterlabUrl) report.jupyterlabUrl = data.jupyterlabUrl;
    schedule();
  });

  scan();
  document.addEventListener("DOMContentLoaded", scan, { once: true });
  let ticks = 0;
  const timer = setInterval(() => {
    scan();
    if (++ticks >= 12) clearInterval(timer);
  }, 2000);
  setInterval(() => {
    if (location.href !== lastHref) scan();
  }, 1000);
})();
