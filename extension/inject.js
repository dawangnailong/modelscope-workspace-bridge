// Runs in the page's MAIN world so it can observe the workspace app's own
// network calls. It never reads or writes credentials; it only reports the
// response shape of /v1/notebooks/paid/get so the adapter can detect drift.
(() => {
  const API_PATH = "/v1/notebooks/paid/get";
  const TAG = "wmc-bridge";

  function report(url, text) {
    if (!String(url).includes(API_PATH)) return;
    let shapeOk = null;
    let jupyterlabUrl = null;
    try {
      const json = JSON.parse(text);
      const value = json && json.Data && json.Data.Notebook && json.Data.Notebook.Url
        ? json.Data.Notebook.Url.JupyterlabUrl
        : undefined;
      shapeOk = typeof value === "string" && value.length > 0;
      if (shapeOk) jupyterlabUrl = value;
    } catch {
      shapeOk = false;
    }
    window.postMessage(
      { source: TAG, kind: "paid-get", shapeOk, jupyterlabUrl },
      "*"
    );
  }

  if (window.fetch) {
    const original = window.fetch;
    window.fetch = function (...args) {
      return original.apply(this, args).then((response) => {
        try {
          const url = typeof args[0] === "string" ? args[0] : args[0] && args[0].url;
          if (url && String(url).includes(API_PATH)) {
            response.clone().text().then((text) => report(url, text)).catch(() => {});
          }
        } catch {
          /* ignore */
        }
        return response;
      });
    };
  }

  const XHR = window.XMLHttpRequest;
  if (XHR) {
    const open = XHR.prototype.open;
    const send = XHR.prototype.send;
    XHR.prototype.open = function (method, url, ...rest) {
      this.__wmcUrl = String(url);
      return open.call(this, method, url, ...rest);
    };
    XHR.prototype.send = function (...args) {
      this.addEventListener("load", () => {
        try {
          if (String(this.__wmcUrl || "").includes(API_PATH)) {
            report(this.__wmcUrl, this.responseText);
          }
        } catch {
          /* ignore */
        }
      });
      return send.apply(this, args);
    };
  }
})();
