#!/usr/bin/env python3
"""Run tests/ext_harness.js with a mock gateway and a fresh relay."""
import os
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_bridge as T  # noqa: E402


def main() -> int:
    mock = T.ThreadingHTTPServer(("127.0.0.1", 8791), T.Mock)
    threading.Thread(target=mock.serve_forever, daemon=True).start()
    env = dict(os.environ, RELAY_URL=T.RELAY, TOKEN=T.TOKEN)
    relay = subprocess.Popen(
        [sys.executable, str(ROOT / "relay" / "relay.py"), "--port", "8790", "--token", T.TOKEN, "--allow-any"],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(T.RELAY + "/healthz", timeout=1)
                break
            except Exception:
                time.sleep(0.1)
        result = subprocess.run(["node", str(ROOT / "tests" / "ext_harness.js")], env=env, text=True)
        return result.returncode
    finally:
        relay.terminate()
        try:
            relay.wait(timeout=3)
        except subprocess.TimeoutExpired:
            relay.kill()
        mock.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
