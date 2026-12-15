#!/usr/bin/env python3
"""Loopback relay between a local agent and a DSW container.

Two independent channels, both optional:

  bridge  The browser extension mirrors gateway session cookies to this process;
          this process calls paimcp (port 9806) with those cookies.

  ide     The browser extension keeps a web-terminal tab open and long-polls
          this process for jobs; it executes them same-origin (files + tmux)
          and returns the result. No cookies leave the browser.

Public surface (127.0.0.1 only):

  POST /mcp             JSON-RPC (MCP: initialize / tools/list / tools/call)
  POST /v1/exec         bridge convenience: {"command": "..."}
  POST /ide/<action>    ide convenience: file_list, file_read, file_write,
                        term_exec, term_sessions, term_kill, snapshot
  GET  /healthz         channel + adapter status

Extension surface:
  POST /sync            bridge: cookies, gateway base, adapter status
  POST /ext/hello       ide: operator tab announces itself
  GET  /ext/next        ide: long-poll for the next job
  POST /ext/result      ide: job result

No third-party dependencies.
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import stat
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional

SERVER_NAME = "wmc-bridge"
SERVER_VERSION = "0.2.0"
MCP_PROTOCOL = "2025-03-26"
GATEWAY_DOMAIN = "dsw-gateway-cn-hangzhou.data.aliyun.com"
TOKEN_FILE = Path.home() / ".config" / "checkoutway" / "relay-token"


# --------------------------------------------------------------------------- #
# state
# --------------------------------------------------------------------------- #

class RelayState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.cookies: List[Dict[str, Any]] = []
        self.gateway_base: str = ""
        self.adapter: Dict[str, Any] = {
            "status": "unknown",
            "reason": "extension has not synced yet",
            "observed_maas": None,
            "adapter_version": None,
        }
        self.mode: str = "unknown"
        self.pages: List[Dict[str, Any]] = []
        self.last_sync: float = 0.0

    def update(self, payload: Dict[str, Any]) -> None:
        with self.lock:
            cookies = payload.get("cookies") or []
            clean = []
            for c in cookies:
                name = str(c.get("name", ""))
                value = str(c.get("value", ""))
                if not name or any(ch in name + value for ch in "\r\n"):
                    continue
                clean.append({"name": name, "value": value})
            self.cookies = clean
            gateway = payload.get("gateway") or {}
            base = str(gateway.get("base") or "").rstrip("/")
            if base:
                self.gateway_base = base
            adapter = payload.get("adapter") or {}
            if adapter:
                self.adapter = adapter
            if payload.get("mode"):
                self.mode = str(payload["mode"])
            if isinstance(payload.get("pages"), list):
                self.pages = payload["pages"][:20]
            self.last_sync = time.time()

    def snapshot(self) -> Dict[str, Any]:
        with self.lock:
            return {
                "adapter": dict(self.adapter),
                "gateway_base": self.gateway_base,
                "cookies": len(self.cookies),
                "cookie_names": [c["name"] for c in self.cookies],
                "last_sync": self.last_sync,
                "mode": self.mode,
                "pages": list(self.pages),
            }

    def cookie_header(self) -> str:
        with self.lock:
            return "; ".join(f"{c['name']}={c['value']}" for c in self.cookies)

    def bridge_ready(self) -> tuple[bool, str, str]:
        with self.lock:
            status = str(self.adapter.get("status", "unknown"))
            if status != "ok":
                return False, "adapter_not_ready", str(self.adapter.get("reason") or f"adapter status={status}")
            if not self.gateway_base:
                return False, "bridge_not_ready", "gateway base unknown"
            if not self.cookies:
                return False, "bridge_not_ready", "no gateway cookies synced"
            return True, "", ""


class Operator:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.last_seen = 0.0
        self.origin = ""
        self.href = ""
        self.mode = ""

    def touch(self, origin: str = "", href: str = "", mode: str = "") -> None:
        with self.lock:
            self.last_seen = time.time()
            if origin:
                self.origin = origin
            if href:
                self.href = href
            if mode:
                self.mode = mode

    def connected(self, window: float = 10.0) -> bool:
        with self.lock:
            return bool(self.last_seen) and (time.time() - self.last_seen) <= window

    def snapshot(self) -> Dict[str, Any]:
        with self.lock:
            return {
                "connected": bool(self.last_seen) and (time.time() - self.last_seen) <= 10.0,
                "last_seen": self.last_seen,
                "origin": self.origin,
                "href": self.href,
                "mode": self.mode,
            }


class Jobs:
    def __init__(self) -> None:
        self.cv = threading.Condition()
        self.pending: List[Dict[str, Any]] = []
        self.results: Dict[str, Dict[str, Any]] = {}
        self.seq = 0

    def submit(self, action: str, args: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        with self.cv:
            self.seq += 1
            job_id = str(self.seq)
            self.pending.append({"id": job_id, "action": action, "args": args})
            self.cv.notify_all()
        deadline = time.time() + timeout
        with self.cv:
            while job_id not in self.results:
                remaining = deadline - time.time()
                if remaining <= 0:
                    self.pending = [p for p in self.pending if p["id"] != job_id]
                    return {"ok": False, "status": 504, "error": "operator_timeout", "detail": action}
                self.cv.wait(min(remaining, 1.0))
            return self.results.pop(job_id)

    def next(self, wait: float) -> Optional[Dict[str, Any]]:
        with self.cv:
            if not self.pending:
                self.cv.wait(wait)
            if self.pending:
                return self.pending.pop(0)
            return None

    def result(self, job_id: str, payload: Dict[str, Any]) -> None:
        with self.cv:
            self.results[job_id] = payload
            self.cv.notify_all()


STATE = RelayState()
OPERATOR = Operator()
JOBS = Jobs()


# --------------------------------------------------------------------------- #
# upstream (bridge)
# --------------------------------------------------------------------------- #

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def upstream(path: str, payload: Dict[str, Any], timeout: float = 60.0) -> Dict[str, Any]:
    ok, code, reason = STATE.bridge_ready()
    if not ok:
        return {"ok": False, "status": 503, "error": code, "detail": reason}

    base = STATE.snapshot()["gateway_base"]
    req = urllib.request.Request(
        base + path,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": f"{SERVER_NAME}/{SERVER_VERSION}",
            "Cookie": STATE.cookie_header(),
        },
    )
    try:
        with _OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read()
            try:
                data = json.loads(raw or b"{}")
            except json.JSONDecodeError:
                data = {"raw": raw[:2000].decode("utf-8", "replace")}
            return {"ok": True, "status": resp.status, "data": data}
    except urllib.error.HTTPError as exc:
        raw = exc.read()[:2000].decode("utf-8", "replace")
        location = exc.headers.get("Location") if exc.headers else None
        if exc.code in (301, 302, 303, 307, 308) or location:
            return {
                "ok": False,
                "status": 401,
                "error": "gateway_auth_required",
                "detail": "gateway redirected to login; open the workspace page again",
                "location": location,
            }
        return {"ok": False, "status": exc.code, "error": "gateway_http_error", "detail": raw}
    except Exception as exc:  # noqa: BLE001 - surfaced to the agent
        return {"ok": False, "status": 502, "error": "gateway_unreachable", "detail": str(exc)}


# --------------------------------------------------------------------------- #
# ide channel
# --------------------------------------------------------------------------- #

def ide_call(action: str, args: Dict[str, Any], timeout: float = 45.0) -> Dict[str, Any]:
    if not OPERATOR.connected():
        return {
            "ok": False,
            "status": 503,
            "error": "operator_not_connected",
            "detail": "open the web-terminal page once, e.g. https://<instance>-proxy-8090.dsw-gateway-cn-hangzhou.data.aliyun.com/",
        }
    return JOBS.submit(action, args, timeout)


IDE_TOOLS: Dict[str, Dict[str, Any]] = {
    "ide_file_list": {"action": "file_list", "timeout": 30, "args": ["path"], "required": ["path"]},
    "ide_file_read": {"action": "file_read", "timeout": 30, "args": ["path"], "required": ["path"]},
    "ide_file_write": {"action": "file_write", "timeout": 30, "args": ["path", "content"], "required": ["path", "content"]},
    "ide_term_exec": {"action": "term_exec", "timeout": 60, "args": ["command", "session_id", "timeout"], "required": ["command"]},
    "ide_term_sessions": {"action": "term_sessions", "timeout": 20, "args": [], "required": []},
    "ide_term_kill": {"action": "term_kill", "timeout": 20, "args": ["id"], "required": ["id"]},
    "ide_snapshot": {"action": "snapshot", "timeout": 20, "args": [], "required": []},
}


def run_ide_tool(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    spec = IDE_TOOLS[name]
    payload = {key: args[key] for key in spec["args"] if key in args}
    timeout = float(spec["timeout"])
    if name == "ide_term_exec" and payload.get("timeout"):
        timeout = float(payload["timeout"]) + 15
    return ide_call(spec["action"], payload, timeout)


# --------------------------------------------------------------------------- #
# MCP surface
# --------------------------------------------------------------------------- #

def _schema(props: Dict[str, Any], required: List[str]) -> Dict[str, Any]:
    return {"type": "object", "properties": props, "required": required, "additionalProperties": False}


BRIDGE_TOOLS: List[Dict[str, Any]] = [
    {
        "name": "shell_exec",
        "description": "Run a shell command through paimcp (bridge channel).",
        "inputSchema": _schema(
            {
                "command": {"type": "string"},
                "exec_dir": {"type": "string"},
                "timeout": {"type": "number"},
                "async_mode": {"type": "boolean"},
            },
            ["command"],
        ),
    },
    {
        "name": "shell_view",
        "description": "Read output of a running paimcp shell session.",
        "inputSchema": _schema({"id": {"type": "string"}}, ["id"]),
    },
    {
        "name": "file_read",
        "description": "Read a file through paimcp (bridge channel).",
        "inputSchema": _schema({"path": {"type": "string"}}, ["path"]),
    },
    {
        "name": "file_write",
        "description": "Write a file through paimcp (bridge channel).",
        "inputSchema": _schema({"path": {"type": "string"}, "content": {"type": "string"}}, ["path", "content"]),
    },
    {
        "name": "system_info",
        "description": "Container/runtime information through paimcp.",
        "inputSchema": _schema({}, []),
    },
]

IDE_TOOL_DEFS: List[Dict[str, Any]] = [
    {
        "name": "ide_file_list",
        "description": "List a directory through the open web-terminal tab (no credentials leave the browser).",
        "inputSchema": _schema({"path": {"type": "string"}}, ["path"]),
    },
    {
        "name": "ide_file_read",
        "description": "Read a text file through the open web-terminal tab.",
        "inputSchema": _schema({"path": {"type": "string"}}, ["path"]),
    },
    {
        "name": "ide_file_write",
        "description": "Write a text file through the open web-terminal tab.",
        "inputSchema": _schema({"path": {"type": "string"}, "content": {"type": "string"}}, ["path", "content"]),
    },
    {
        "name": "ide_term_exec",
        "description": "Run a command in a tmux shell inside the container, via the open web-terminal tab.",
        "inputSchema": _schema(
            {
                "command": {"type": "string"},
                "session_id": {"type": "string", "description": "Reuse an existing tmux session id."},
                "timeout": {"type": "number", "description": "Seconds before returning partial output."},
            },
            ["command"],
        ),
    },
    {
        "name": "ide_term_sessions",
        "description": "List tmux sessions visible to the web terminal.",
        "inputSchema": _schema({}, []),
    },
    {
        "name": "ide_term_kill",
        "description": "Kill a tmux session by id.",
        "inputSchema": _schema({"id": {"type": "string"}}, ["id"]),
    },
    {
        "name": "ide_snapshot",
        "description": "Return URL, title and visible text of the open workspace/terminal tab.",
        "inputSchema": _schema({}, []),
    },
]

ALL_TOOLS = BRIDGE_TOOLS + IDE_TOOL_DEFS


def bridge_tool(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    if name == "shell_exec":
        payload = {"command": args.get("command", "")}
        if args.get("exec_dir"):
            payload["exec_dir"] = args["exec_dir"]
        if args.get("timeout"):
            payload["timeout"] = args["timeout"]
        if args.get("async_mode"):
            payload["async_mode"] = True
        return upstream("/v1/shell/exec", payload, float(args.get("timeout") or 60) + 5)
    if name == "shell_view":
        return upstream("/v1/shell/view", {"id": args.get("id", "")})
    if name == "file_read":
        return upstream("/v1/file/read", {"path": args.get("path", "")})
    if name == "file_write":
        return upstream("/v1/file/write", {"path": args.get("path", ""), "content": args.get("content", "")})
    if name == "system_info":
        return upstream("/v1/system", {})
    return {"ok": False, "status": 400, "error": "unknown_tool", "detail": name}


def mcp_handle(request: Dict[str, Any]) -> tuple[int, Optional[Dict[str, Any]]]:
    method = request.get("method")
    req_id = request.get("id")
    params = request.get("params") or {}

    if method in ("notifications/initialized", "notifications/cancelled"):
        return 202, None

    def ok(result: Any) -> tuple[int, Dict[str, Any]]:
        return 200, {"jsonrpc": "2.0", "id": req_id, "result": result}

    def err(code: int, message: str) -> tuple[int, Dict[str, Any]]:
        return 200, {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}

    if method == "initialize":
        return ok(
            {
                "protocolVersion": params.get("protocolVersion") or MCP_PROTOCOL,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                "instructions": (
                    "Bridge tools execute through paimcp with a mirrored gateway session. "
                    "IDE tools execute inside the open web-terminal tab without exporting cookies."
                ),
            }
        )
    if method == "ping":
        return ok({})
    if method == "tools/list":
        return ok({"tools": ALL_TOOLS})
    if method == "tools/call":
        name = params.get("name", "")
        args = params.get("arguments") or {}
        if name in IDE_TOOLS:
            result = run_ide_tool(name, args)
        elif any(t["name"] == name for t in BRIDGE_TOOLS):
            result = bridge_tool(name, args)
        else:
            return err(-32602, f"unknown tool: {name}")
        text = json.dumps(result, ensure_ascii=False)
        return ok({"content": [{"type": "text", "text": text}], "isError": not result.get("ok", False)})
    return err(-32601, f"method not found: {method}")


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #

def _secure_eq(a: str, b: str) -> bool:
    return secrets.compare_digest(a.encode(), b.encode())


class Handler(BaseHTTPRequestHandler):
    server_version = f"{SERVER_NAME}/{SERVER_VERSION}"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type, x-relay-token, authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")

    def _json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _empty(self, status: int) -> None:
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def _body(self) -> Optional[Dict[str, Any]]:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if length <= 0 or length > 8 * 1024 * 1024:
            return None
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            return None

    def _bearer_ok(self) -> bool:
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        return _secure_eq(header[7:].strip(), self.server.token)  # type: ignore[attr-defined]

    def _relay_ok(self) -> bool:
        return _secure_eq(self.headers.get("X-Relay-Token", ""), self.server.token)  # type: ignore[attr-defined]

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._empty(204)

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]
        if path == "/healthz":
            snap = STATE.snapshot()
            bridge_ok, bridge_code, bridge_reason = STATE.bridge_ready()
            self._json(
                200,
                {
                    "ok": bridge_ok or OPERATOR.connected(),
                    "mode": snap["mode"],
                    "bridge": {"ready": bridge_ok, "error": bridge_code, "detail": bridge_reason},
                    "adapter": snap["adapter"],
                    "gateway_base": snap["gateway_base"],
                    "cookies": snap["cookies"],
                    "operator": OPERATOR.snapshot(),
                    "last_sync": snap["last_sync"],
                },
            )
            return
        if path == "/ext/next":
            if not self._relay_ok():
                self._json(401, {"ok": False, "error": "relay_token_invalid"})
                return
            OPERATOR.touch()
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            wait = 20.0
            for part in query.split("&"):
                if part.startswith("timeout="):
                    try:
                        wait = max(0.0, min(float(part[8:]), 25.0))
                    except ValueError:
                        pass
            job = JOBS.next(wait)
            if job is None:
                self._empty(204)
                return
            self._json(200, job)
            return
        self._json(404, {"ok": False, "error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]

        if path == "/sync":
            if not self._relay_ok():
                self._json(401, {"ok": False, "error": "relay_token_invalid"})
                return
            payload = self._body()
            if payload is None:
                self._json(400, {"ok": False, "error": "bad_json"})
                return
            base = str((payload.get("gateway") or {}).get("base") or "")
            if base and not self.server.allow_any:  # type: ignore[attr-defined]
                host_ok = (
                    base.startswith("https://")
                    and base.split("://", 1)[1].split("/", 1)[0].endswith("." + GATEWAY_DOMAIN)
                )
                if not host_ok:
                    self._json(400, {"ok": False, "error": "untrusted_gateway_base", "detail": base})
                    return
            STATE.update(payload)
            self._json(200, {"ok": True, "cookies": len(STATE.cookies), "mode": STATE.mode})
            return

        if path == "/ext/hello":
            if not self._relay_ok():
                self._json(401, {"ok": False, "error": "relay_token_invalid"})
                return
            payload = self._body() or {}
            OPERATOR.touch(
                origin=str(payload.get("origin") or ""),
                href=str(payload.get("href") or ""),
                mode=str(payload.get("mode") or ""),
            )
            self._json(200, {"ok": True, "operator": OPERATOR.snapshot()})
            return

        if path == "/ext/result":
            if not self._relay_ok():
                self._json(401, {"ok": False, "error": "relay_token_invalid"})
                return
            payload = self._body()
            if payload is None or not payload.get("id"):
                self._json(400, {"ok": False, "error": "bad_result"})
                return
            OPERATOR.touch()
            result = payload.get("result")
            if result is None:
                result = {"ok": False, "error": payload.get("error") or "operator_error"}
            JOBS.result(str(payload["id"]), result)
            self._json(200, {"ok": True})
            return

        if path in ("/v1/exec", "/mcp") or path.startswith("/ide/"):
            if not self._bearer_ok():
                self._json(401, {"ok": False, "error": "bearer_token_invalid"})
                return
            payload = self._body()
            if payload is None:
                self._json(400, {"ok": False, "error": "bad_json"})
                return

            if path == "/v1/exec":
                result = upstream(
                    "/v1/shell/exec",
                    {
                        "command": str(payload.get("command", "")),
                        **({"exec_dir": payload["exec_dir"]} if payload.get("exec_dir") else {}),
                        **({"timeout": payload["timeout"]} if payload.get("timeout") else {}),
                        **({"async_mode": True} if payload.get("async_mode") else {}),
                    },
                    float(payload.get("timeout") or 60) + 5,
                )
                self._json(result["status"], result)
                return

            if path == "/mcp":
                status, response = mcp_handle(payload)
                if response is None:
                    self._empty(status)
                    return
                self._json(status, response)
                return

            action = path[len("/ide/"):].replace("/", "_")
            tool_name = {
                "file_list": "ide_file_list",
                "file_read": "ide_file_read",
                "file_write": "ide_file_write",
                "term_exec": "ide_term_exec",
                "term_sessions": "ide_term_sessions",
                "term_kill": "ide_term_kill",
                "snapshot": "ide_snapshot",
            }.get(action)
            if tool_name is None:
                self._json(404, {"ok": False, "error": "unknown_ide_action", "detail": action})
                return
            result = run_ide_tool(tool_name, payload)
            if isinstance(result, dict) and result.get("ok") is False:
                self._json(int(result.get("status") or 502), result)
            else:
                self._json(200, {"ok": True, "result": result})
            return

        self._json(404, {"ok": False, "error": "not_found"})


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #

def load_token(explicit: Optional[str]) -> str:
    if explicit:
        return explicit
    env = os.environ.get("RELAY_TOKEN")
    if env:
        return env
    if TOKEN_FILE.exists():
        token = TOKEN_FILE.read_text().strip()
        if token:
            return token
    token = secrets.token_hex(24)
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    TOKEN_FILE.write_text(token + "\n")
    os.chmod(TOKEN_FILE, stat.S_IRUSR | stat.S_IWUSR)
    return token


def main() -> int:
    parser = argparse.ArgumentParser(description="Loopback relay for a DSW container.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument("--token", default=None, help="Bearer token; defaults to $RELAY_TOKEN or the token file.")
    parser.add_argument("--allow-any", action="store_true", help="Test mode: accept any gateway base, including http.")
    args = parser.parse_args()

    token = load_token(args.token)
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.token = token  # type: ignore[attr-defined]
    httpd.allow_any = args.allow_any  # type: ignore[attr-defined]
    print(f"relay listening on http://{args.host}:{args.port}")
    print(f"token: {token}")
    print(f"token file: {TOKEN_FILE}")
    print("bridge: open the workspace page; ide: open the -proxy-8090 web terminal once")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
