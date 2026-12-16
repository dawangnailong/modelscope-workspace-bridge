#!/usr/bin/env python3
"""Run the extension test suite: Node harness + embedded Python script checks."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main() -> int:
    commands = [
        ["node", str(ROOT / "tests" / "ext_harness.js")],
        [sys.executable, str(ROOT / "tests" / "test_inject_scripts.py")],
    ]
    for command in commands:
        print(f"$ {' '.join(command)}")
        result = subprocess.run(command)
        if result.returncode != 0:
            return result.returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
