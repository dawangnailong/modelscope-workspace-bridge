#!/usr/bin/env python3
"""Bridge-channel test for relay/relay.py (mock paimcp gateway)."""
import json
import subprocess
from pathlib import Path
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
TOKEN = "bridge-token"
RELAY = "http://127.0.0.1:8790"
MOCK = "http://127.0.0.1:8791"
seen = {}


class Mock(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, payload, headers=None):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        seen["cookie"] = self.headers.get("Cookie")
        if seen["cookie"] == "sess=redirect":
            self._send(302, {"code": 302}, {"Location": "https://account.aliyun.com/login"})
            return
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            payload = {}
        if self.path == "/v1/shell/exec":
            self._send(200, {"success": True, "data": {"output": "ran: " + payload.get("command", ""), "exit_code": 0}})
        else:
            self._send(404, {"success": False})


def call(url, method="GET", body=None, headers=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, (json.loads(raw) if raw else {})


def sync(adapter="ok", cookie="sess=abc", base=MOCK, relay=RELAY, token=TOKEN):
    return call(
        relay + "/sync",
        "POST",
        {
            "mode": "bridge",
            "adapter": {"status": adapter, "reason": "" if adapter == "ok" else "drift"},
            "gateway": {"base": base},
            "cookies": [{"name": cookie.split("=")[0], "value": cookie.split("=", 1)[1]}] if cookie else [],
        },
        {"X-Relay-Token": token},
    )


def main():
    mockd = ThreadingHTTPServer(("127.0.0.1", 8791), Mock)
    threading.Thread(target=mockd.serve_forever, daemon=True).start()
    proc = subprocess.Popen(
        [sys.executable, str(ROOT / "relay" / "relay.py"), "--port", "8790", "--token", TOKEN, "--allow-any"],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    strict = None
    try:
        for _ in range(50):
            try:
                call(RELAY + "/healthz")
                break
            except Exception:
                time.sleep(0.1)

        failed = []

        def check(name, cond, extra=""):
            print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + str(extra)[:300]))
            if not cond:
                failed.append(name)

        check("rejects missing bearer", call(RELAY + "/v1/exec", "POST", {"command": "x"})[0] == 401)
        check("rejects missing relay token", call(RELAY + "/sync", "POST", {})[0] == 401)

        status, body = sync()
        check("sync ok", status == 200 and body.get("ok"), body)
        status, health = call(RELAY + "/healthz")
        check("health bridge ready", health.get("bridge", {}).get("ready") is True and health.get("cookies") == 1, health)

        status, body = call(RELAY + "/v1/exec", "POST", {"command": "echo hi"}, {"Authorization": "Bearer " + TOKEN})
        check("exec ok", status == 200 and body.get("ok") and "ran: echo hi" in json.dumps(body), body)
        check("cookie forwarded", seen.get("cookie") == "sess=abc", seen.get("cookie"))

        sync("outdated")
        status, body = call(RELAY + "/v1/exec", "POST", {"command": "x"}, {"Authorization": "Bearer " + TOKEN})
        check("refuses outdated adapter", status == 503 and body.get("error") == "adapter_not_ready", body)

        sync("ok", cookie="sess=redirect")
        status, body = call(RELAY + "/v1/exec", "POST", {"command": "x"}, {"Authorization": "Bearer " + TOKEN})
        check("maps 302 to gateway_auth_required", status == 401 and body.get("error") == "gateway_auth_required", body)

        strict = subprocess.Popen(
            [sys.executable, str(ROOT / "relay" / "relay.py"), "--port", "8793", "--token", TOKEN],
            cwd=str(ROOT),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        for _ in range(50):
            try:
                call("http://127.0.0.1:8793/healthz")
                break
            except Exception:
                time.sleep(0.1)
        status, body = sync(base="https://evil.example.com", relay="http://127.0.0.1:8793")
        check("rejects untrusted base", status == 400 and body.get("error") == "untrusted_gateway_base", body)
        status, body = sync(base="https://2509763-proxy-9806.dsw-gateway-cn-hangzhou.data.aliyun.com", relay="http://127.0.0.1:8793")
        check("accepts real gateway base", status == 200 and body.get("ok"), body)

        print()
        if failed:
            print("FAILED:", ", ".join(failed))
            return 1
        print("all bridge checks passed")
        return 0
    finally:
        if strict:
            strict.terminate()
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
        mockd.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
