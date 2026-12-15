#!/usr/bin/env python3
"""Run tests/ext_harness.js (IDE-only service-worker harness; needs node)."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main() -> int:
    result = subprocess.run(["node", str(ROOT / "tests" / "ext_harness.js")], text=True)
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
