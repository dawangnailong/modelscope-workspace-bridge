#!/usr/bin/env python3
"""Simulates operator.js (web-terminal page) against a live/mocked web-terminal
at 127.0.0.1:8090 and drives the IDE-only relay endpoints.

Needs websocket-client; a local mock is in tests/mock_web_terminal.py."""
import json
import subprocess
from pathlib import Path
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import websocket

RELAY = "http://127.0.0.1:8790"
WT = "http://127.0.0.1:8090"
ROOT = Path(__file__).resolve().parents[1]
TOKEN = "idetoken-xyz"
WS_BASE = "ws://127.0.0.1:8090/api/ws/term"
stop = threading.Event()


def req(url, method="GET", body=None, headers=None):
    data = None if body is None else json.dumps(body).encode()
    r = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            raw = resp.read()
            ctype = resp.headers.get("content-type", "")
            return resp.status, (json.loads(raw) if "json" in ctype and raw else raw.decode(errors="replace"))
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, (json.loads(raw) if raw and b"{" in raw[:2] else raw.decode(errors="replace"))


def clean(text):
    import re
    return re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text)


def term_exec(args):
    nonce = "n%d" % int(time.time() * 1000 % 1_000_000)
    sid = args.get("session_id")
    if not sid:
        status, created = req(WT + "/api/sessions", "POST", {})
        assert status == 201, created
        sid = created["id"]
    ws = websocket.create_connection(f"{WS_BASE}?session={sid}&cols=120&rows=40", timeout=10)
    ws.send_binary(("\x0c").encode())  # clear screen
    time.sleep(0.2)
    line = f"{args['command']}; printf '\\n__WMC_DONE_{nonce}_%s__\\n' \"$?\"\n"
    ws.send_binary(line.encode())
    deadline = time.time() + float(args.get("timeout") or 20)
    buf = ""
    timed_out = False
    while True:
        if time.time() > deadline:
            timed_out = True
            break
        try:
            ws.settimeout(max(0.5, deadline - time.time()))
            frame = ws.recv()
        except websocket.WebSocketTimeoutException:
            timed_out = True
            break
        if isinstance(frame, bytes):
            buf += frame.decode("utf-8", "replace")
        marker = f"__WMC_DONE_{nonce}_"
        idx = buf.find(marker)
        if idx >= 0:
            tail = buf[idx + len(marker):]
            exit_code = None
            if tail and tail[0].isdigit():
                exit_code = int(tail.split("__", 1)[0])
            buf = buf[:idx]
            break
    ws.close()
    return {"ok": True, "session_id": sid, "output": clean(buf).strip(), "exit_code": locals().get("exit_code"), "timed_out": timed_out}


def run_job(job):
    action, args = job["action"], job.get("args") or {}
    if action == "file_list":
        return req(WT + "/api/files/list?path=" + urllib.parse.quote(args.get("path", "/")))[1]
    if action == "file_read":
        status, body = req(WT + "/api/files/read?path=" + urllib.parse.quote(args.get("path", "/")))
        return {"content": body} if status == 200 else {"error": body}
    if action == "file_write":
        status, body = req(WT + "/api/files/write", "PUT", {"path": args["path"], "content": args["content"]})
        return body if status == 200 else {"error": body}
    if action == "term_sessions":
        return req(WT + "/api/sessions")[1]
    if action == "term_kill":
        status, body = req(WT + "/api/sessions/" + urllib.parse.quote(args["id"]), "DELETE")
        return {"status": status}
    if action == "term_exec":
        return term_exec(args)
    if action == "snapshot":
        return {"href": "http://127.0.0.1:8090/", "title": "web-terminal"}
    return {"error": "unknown action " + action}


def operator_loop():
    req(RELAY + "/ext/hello", "POST", {"origin": WT, "href": WT + "/", "mode": "ide"}, {"X-Relay-Token": TOKEN})
    while not stop.is_set():
        status, job = req(RELAY + "/ext/next?timeout=1", headers={"X-Relay-Token": TOKEN})
        if status == 204:
            continue
        if status != 200:
            time.sleep(0.2)
            continue
        try:
            result = run_job(job)
            req(RELAY + "/ext/result", "POST", {"id": job["id"], "ok": True, "result": result}, {"X-Relay-Token": TOKEN})
        except Exception as exc:  # noqa: BLE001
            req(RELAY + "/ext/result", "POST", {"id": job["id"], "ok": False, "error": str(exc)}, {"X-Relay-Token": TOKEN})


def main():
    proc = subprocess.Popen(
        [sys.executable, str(ROOT / "relay" / "relay.py"), "--port", "8790", "--token", TOKEN],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(50):
            try:
                req(RELAY + "/healthz")
                break
            except Exception:
                time.sleep(0.1)
        threading.Thread(target=operator_loop, daemon=True).start()
        time.sleep(0.3)

        failed = []

        def check(name, cond, extra=""):
            print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + str(extra)[:300]))
            if not cond:
                failed.append(name)

        hdr = {"Authorization": "Bearer " + TOKEN}

        # operator connected
        status, health = req(RELAY + "/healthz")
        check("operator connected", health.get("operator", {}).get("connected") is True, health)

        # file list
        status, body = req(RELAY + "/ide/file/list", "POST", {"path": "/mnt/workspace/checkOutWay"}, hdr)
        entries = (body.get("result") or {}).get("entries") if isinstance(body, dict) else None
        check("ide file_list", status == 200 and body.get("ok") and isinstance(entries, list) and len(entries) > 0, body)

        # file write + read
        probe = "/tmp/wmc_ide_probe.txt"
        status, body = req(RELAY + "/ide/file/write", "POST", {"path": probe, "content": "hello-ide\n"}, hdr)
        check("ide file_write", status == 200 and body.get("ok"), body)
        status, body = req(RELAY + "/ide/file/read", "POST", {"path": probe}, hdr)
        text = json.dumps(body)
        check("ide file_read", status == 200 and body.get("ok") and "hello-ide" in text, body)

        # terminal exec
        status, body = req(RELAY + "/ide/term/exec", "POST", {"command": "echo ide-ok; pwd", "timeout": 15}, hdr)
        out = json.dumps(body)
        check("ide term_exec", status == 200 and body.get("ok") and "ide-ok" in out, body)
        sid = (body.get("result") or {}).get("session_id") if isinstance(body, dict) else None
        check("term_exec returned session", bool(sid), body)

        # sessions list
        status, body = req(RELAY + "/ide/term/sessions", "POST", {}, hdr)
        check("ide term_sessions", status == 200 and body.get("ok"), body)

        # MCP ide tool
        status, body = req(
            RELAY + "/mcp",
            "POST",
            {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "ide_term_exec", "arguments": {"command": "echo via-mcp", "timeout": 15}}},
            hdr,
        )
        text = json.dumps(body)
        check("mcp ide_term_exec", status == 200 and "via-mcp" in text, body)
        status, body = req(RELAY + "/mcp", "POST", {"jsonrpc": "2.0", "id": 10, "method": "tools/list"}, hdr)
        names = [t["name"] for t in body["result"]["tools"]]
        check("mcp lists ide tools only", "ide_term_exec" in names and "shell_exec" not in names and all(n.startswith("ide_") for n in names), names)
        status, body = req(RELAY + "/v1/exec", "POST", {"command": "x"}, hdr)
        check("archived bridge endpoint removed (/v1/exec)", status == 404, f"{status} {str(body)[:120]}")
        status, body = req(RELAY + "/sync", "POST", {"cookies": []}, {"X-Relay-Token": TOKEN})
        check("archived bridge endpoint removed (/sync)", status == 404, f"{status} {str(body)[:120]}")
        status, body = req(RELAY + "/healthz")
        check("healthz reports ide mode", body.get("mode") == "ide" and "bridge" not in body, body)

        # kill session
        if sid:
            status, body = req(RELAY + "/ide/term/kill", "POST", {"id": sid}, hdr)
            check("ide term_kill", status == 200 and body.get("ok"), body)

        print()
        if failed:
            print("FAILED:", ", ".join(failed))
            return 1
        print("all ide checks passed")
        return 0
    finally:
        stop.set()
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    raise SystemExit(main())
