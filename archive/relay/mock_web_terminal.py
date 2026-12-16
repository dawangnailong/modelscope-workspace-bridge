#!/usr/bin/env python3
"""Minimal mock of the ModelScope web-terminal API on 127.0.0.1:8090.

Implements the subset operator.js / test_ide.py call:
  POST /api/sessions, GET /api/sessions, DELETE /api/sessions/<id>
  GET  /api/files/list?path=
  GET  /api/files/read?path=
  PUT  /api/files/write   {"path","content"}
  WS   /api/ws/term?session=&cols=&rows=
Runs with the .venv-jupyter python (tornado).
"""
import json
import re
import uuid

import tornado.ioloop
import tornado.web
import tornado.websocket

FILES = {}
SESSIONS = {}


def clean(text):
    return re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text).replace("\r", "")


class Sessions(tornado.web.RequestHandler):
    def get(self):
        self.set_header("Content-Type", "application/json")
        self.write(json.dumps({"sessions": list(SESSIONS.values())}))

    def post(self):
        sid = "s-" + uuid.uuid4().hex[:8]
        SESSIONS[sid] = {"id": sid}
        self.set_status(201)
        self.set_header("Content-Type", "application/json")
        self.write(json.dumps({"id": sid}))


class Session(tornado.web.RequestHandler):
    def delete(self, sid):
        SESSIONS.pop(sid, None)
        self.set_status(204)


class FileList(tornado.web.RequestHandler):
    def get(self):
        path = self.get_argument("path", "/")
        self.set_header("Content-Type", "application/json")
        self.write(json.dumps({"path": path, "entries": [{"name": "checkOutWay", "type": "dir"}]}))


class FileRead(tornado.web.RequestHandler):
    def get(self):
        path = self.get_argument("path", "/")
        if path not in FILES:
            self.set_status(404)
            self.write("not found")
            return
        self.set_header("Content-Type", "text/plain")
        self.write(FILES[path])


class FileWrite(tornado.web.RequestHandler):
    def put(self):
        body = json.loads(self.request.body or b"{}")
        FILES[body.get("path", "")] = body.get("content", "")
        self.set_header("Content-Type", "application/json")
        self.write(json.dumps({"ok": True, "path": body.get("path", "")}))


class Term(tornado.websocket.WebSocketHandler):
    def open(self, *args):
        self.session = self.get_argument("session", "")

    def on_message(self, message):
        if isinstance(message, bytes):
            message = message.decode("utf-8", "replace")
        if message == "\x0c":
            return
        m = re.search(r"__WMC_DONE_([^_]+)_", message)
        marker = ("__WMC_DONE_%s_" % m.group(1)) if m else "__WMC_DONE_none_"
        # emulate a shell: echo back a plausible output then exit code 0
        cmd = message.split("; printf")[0].strip()
        out = clean(cmd) + "\n/mnt/workspace\n"
        self.write_message((out + marker + "0__\n").encode("utf-8"), binary=True)


def main():
    app = tornado.web.Application([
        (r"/api/sessions", Sessions),
        (r"/api/sessions/(.+)", Session),
        (r"/api/files/list", FileList),
        (r"/api/files/read", FileRead),
        (r"/api/files/write", FileWrite),
        (r"/api/ws/term", Term),
    ])
    app.listen(8090, address="127.0.0.1")
    print("mock web terminal on http://127.0.0.1:8090", flush=True)
    tornado.ioloop.IOLoop.current().start()


if __name__ == "__main__":
    main()
