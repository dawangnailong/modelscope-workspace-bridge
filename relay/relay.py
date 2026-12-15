#!/usr/bin/env python3
"""Loopback relay between a local agent and a ModelScope web-terminal tab.

IDE channel only:

  The browser extension keeps a -proxy-8090 web-terminal tab open and
  long-polls this process for jobs; it executes them same-origin (files + tmux)
  and returns the result. No cookies are read or exported by the extension and
  no cloud credentials reach this process.

Public surface (127.0.0.1 only):

  POST /mcp             JSON-RPC (MCP: initialize / tools/list / tools/call)
  POST /ide/<action>    shortcut: file_list, file_read, file_write, term_exec,
                        term_sessions, term_kill, snapshot
  GET  /healthz         operator status

Extension surface:
  POST /ext/hello       ide: operator tab announces itself
  GET  /ext/next        ide: long-poll for the next job
  POST /ext/result      ide: job result

The old cookie-mirroring "bridge" channel is archived under archive/bridge/.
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional

SERVER_NAME = "wmc-bridge"
SERVER_VERSION = "0.3.0"
MCP_PROTOCOL = "2025-03-26"
TOKEN_FILE = Path.home() / ".config" / "checkoutway" / "relay-token"


# --------------------------------------------------------------------------- #
# state
# --------------------------------------------------------------------------- #

class Operator:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.last_seen = 0.0
        self.origin = ""
        self.href = ""
        self.mode = ""
        self.note: Dict[str, Any] = {}

    def touch(
        self,
        origin: str = "",
        href: str = "",
        mode: str = "",
        note: Optional[Dict[str, Any]] = None,
    ) -> None:
        with self.lock:
            self.last_seen = time.time()
            if origin:
                self.origin = origin
            if href:
                self.href = href
            if mode:
                self.mode = mode
            if note is not None:
                self.note = note

    def connected(self, window: float = 35.0) -> bool:
        with self.lock:
            return bool(self.last_seen) and (time.time() - self.last_seen) <= window

    def snapshot(self) -> Dict[str, Any]:
        with self.lock:
            return {
                "connected": bool(self.last_seen) and (time.time() - self.last_seen) <= 35.0,
                "last_seen": self.last_seen,
                "origin": self.origin,
                "href": self.href,
                "mode": self.mode or "ide",
                "note": dict(self.note),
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


OPERATOR = Operator()
JOBS = Jobs()


# --------------------------------------------------------------------------- #
# ide channel
# --------------------------------------------------------------------------- #

def ide_call(action: str, args: Dict[str, Any], timeout: float = 45.0) -> Dict[str, Any]:
    if not OPERATOR.connected():
        return {
            "ok": False,
            "status": 503,
            "error": "operator_not_connected",
            "detail": "open https://www.modelscope.cn/code/workspace and keep the tab open",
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
    "ide_probe": {"action": "probe", "timeout": 30, "args": [], "required": []},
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
    {
        "name": "ide_probe",
        "description": "Diagnostics: whether the workspace web IDE is reachable and which internal services are exposed.",
        "inputSchema": _schema({}, []),
    },
]

ALL_TOOLS = IDE_TOOL_DEFS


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
                    "IDE tools execute inside the open web-terminal tab (same-origin). "
                    "No cookies are read or exported; keep the -proxy-8090 tab open."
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
        else:
            return err(-32602, f"unknown tool: {name}")
        text = json.dumps(result, ensure_ascii=False)
        is_error = isinstance(result, dict) and result.get("ok") is False
        return ok({"content": [{"type": "text", "text": text}], "isError": is_error})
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

    def _json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _empty(self, status: int) -> None:
        self.send_response(status)
        self.send_header("Content-Length", "0")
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
            snap = OPERATOR.snapshot()
            self._json(
                200,
                {
                    "ok": snap["connected"],
                    "mode": "ide",
                    "operator": snap,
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
            OPERATOR.touch()
            if job is None:
                self._empty(204)
                return
            self._json(200, job)
            return
        self._json(404, {"ok": False, "error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]

        if path == "/ext/hello":
            if not self._relay_ok():
                self._json(401, {"ok": False, "error": "relay_token_invalid"})
                return
            payload = self._body() or {}
            note = payload.get("note")
            OPERATOR.touch(
                origin=str(payload.get("origin") or ""),
                href=str(payload.get("href") or ""),
                mode="ide",
                note=note if isinstance(note, dict) else None,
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

        if path == "/mcp" or path.startswith("/ide/"):
            if not self._bearer_ok():
                self._json(401, {"ok": False, "error": "bearer_token_invalid"})
                return
            payload = self._body()
            if payload is None:
                self._json(400, {"ok": False, "error": "bad_json"})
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
                "probe": "ide_probe",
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
    parser = argparse.ArgumentParser(description="Loopback relay for a DSW web-terminal tab (IDE channel only).")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument("--token", default=None, help="Bearer token; defaults to $RELAY_TOKEN or the token file.")
    args = parser.parse_args()

    token = load_token(args.token)
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.token = token  # type: ignore[attr-defined]
    print(f"relay listening on http://{args.host}:{args.port}")
    print(f"token: {token}")
    print(f"token file: {TOKEN_FILE}")
    print("open the -proxy-8090 web terminal once and leave the tab open")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
