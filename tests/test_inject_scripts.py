#!/usr/bin/env python3
"""Checks the Python helper scripts embedded in extension/workspace_inject.js.

The web-IDE adapter runs these scripts inside the workspace container via
`python3 -c "$(printf '%s' <base64> | base64 -d)" ...`. This test extracts the
String.raw template literals from the adapter, runs them against a temporary
directory tree, and verifies the JSON/text they return.
"""
from __future__ import annotations

import base64
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INJECT = ROOT / "extension" / "workspace_inject.js"

failed = 0


def check(name: str, cond: bool, extra: object = None) -> None:
    global failed
    if cond:
        print(f"PASS {name}")
    else:
        failed += 1
        print(f"FAIL {name}" + (f"  {str(extra)[:400]}" if extra is not None else ""))


def extract_scripts(source: str) -> dict[str, str]:
    scripts = {}
    pattern = re.compile(r"const (PY_[A-Z_]+)\s*=\s*String\.raw`([\s\S]*?)`;")
    for match in pattern.finditer(source):
        scripts[match.group(1)] = match.group(2)
    return scripts


def run_script(script: str, args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-c", script, *args],
        capture_output=True,
        text=True,
        timeout=30,
    )


def build_tree(base: Path) -> None:
    (base / "src" / "lib").mkdir(parents=True)
    (base / "src" / "app.py").write_text("def main():\n    x = 'needle'\n    return x\n", encoding="utf-8")
    (base / "src" / "lib" / "util.js").write_text("export const needle = 1;\n", encoding="utf-8")
    (base / "tests").mkdir()
    (base / "tests" / "test_app.py").write_text("def test_needle():\n    pass\n", encoding="utf-8")
    (base / "deep" / "a" / "b").mkdir(parents=True)
    (base / "deep" / "a" / "b" / "c.txt").write_text("needle\n", encoding="utf-8")
    (base / "README.md").write_text("# demo\n" + "x" * 40 + "\n", encoding="utf-8")
    (base / ".git").mkdir()
    (base / ".git" / "config").write_text("needle\n", encoding="utf-8")
    (base / "bin.dat").write_bytes(b"needle\x00binary\n")
    (base / "notes.txt").write_text("αβγ needle line\n", encoding="utf-8")


def main() -> int:
    scripts = extract_scripts(INJECT.read_text(encoding="utf-8"))
    for name in ("PY_DIR_TREE", "PY_FILE_SEARCH", "PY_FILE_SEARCH_TEXT"):
        check(f"script {name} embedded in workspace_inject.js", name in scripts)

    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        build_tree(base)

        # ---- dir_tree ----
        r0 = run_script(scripts["PY_DIR_TREE"], [str(base), "0", "100"])
        check("dir_tree maxDepth=0 shows root only", r0.returncode == 0 and r0.stdout.strip() == str(base), r0.stdout)

        r1 = run_script(scripts["PY_DIR_TREE"], [str(base), "1", "100"])
        check(
            "dir_tree maxDepth=1 lists direct children only",
            r1.returncode == 0
            and "├── src/" in r1.stdout
            and "├── deep/" in r1.stdout
            and "app.py" not in r1.stdout
            and "test_app.py" not in r1.stdout,
            r1.stdout,
        )

        r2 = run_script(scripts["PY_DIR_TREE"], [str(base), "2", "100"])
        check("dir_tree maxDepth=2 includes src children", "app.py" in r2.stdout and "lib/" in r2.stdout, r2.stdout)
        check("dir_tree maxDepth=2 excludes depth-3 file", "c.txt" not in r2.stdout, r2.stdout)

        r5 = run_script(scripts["PY_DIR_TREE"], [str(base), "5", "100"])
        check("dir_tree maxDepth=5 reaches deep file", "c.txt" in r5.stdout, r5.stdout)

        rcut = run_script(scripts["PY_DIR_TREE"], [str(base), "5", "2"])
        check("dir_tree respects entry limit", "(truncated" in rcut.stdout, rcut.stdout)

        rmissing = run_script(scripts["PY_DIR_TREE"], [str(base / "nope"), "2", "100"])
        check("dir_tree missing dir exits non-zero", rmissing.returncode != 0 and "directory not found" in rmissing.stdout, rmissing.stdout)

        # ---- file_search ----
        def search(pattern: str, filters: list[str] | None = None, limit: int = 100) -> dict:
            res = run_script(scripts["PY_FILE_SEARCH"], [str(base), pattern, json.dumps(filters or []), str(limit)])
            assert res.returncode == 0, res.stdout + res.stderr
            return json.loads(res.stdout)

        out = search("*.py")
        check("file_search '*.py' matches at any depth", sorted(out["files"]) == ["src/app.py", "tests/test_app.py"], out)

        out = search("src/**/*.py")
        check("file_search 'src/**/*.py'", out["files"] == ["src/app.py"], out)

        out = search("**/*.js")
        check("file_search '**/*.js'", out["files"] == ["src/lib/util.js"], out)

        out = search("*.py", ["!tests/**"])
        check("file_search exclude filter", out["files"] == ["src/app.py"], out)

        out = search("*.py", ["src/"])
        check("file_search include filter with trailing slash", out["files"] == ["src/app.py"], out)

        out = search("*.py", ["src/**", "!**/lib/**"])
        check("file_search include + exclude filters", out["files"] == ["src/app.py"], out)

        out = search("config")
        check("file_search skips .git", out["files"] == [], out)

        out = search("*.py", None, 1)
        check("file_search respects limit and reports truncation", len(out["files"]) == 1 and out["truncated"] is True, out)

        out = search("does-not-exist-*")
        check("file_search no matches", out["files"] == [] and out["truncated"] is False, out)

        # ---- file_search_text ----
        def search_text(query: str, regex: bool = False, filters: list[str] | None = None, limit: int = 100) -> dict:
            res = run_script(
                scripts["PY_FILE_SEARCH_TEXT"],
                [str(base), query, "1" if regex else "0", json.dumps(filters or []), str(limit)],
            )
            assert res.returncode == 0, res.stdout + res.stderr
            return json.loads(res.stdout)

        out = search_text("needle")
        files = {m["file"] for m in out["matches"]}
        check(
            "search_text literal matches (skips .git and binary)",
            files == {"src/app.py", "src/lib/util.js", "tests/test_app.py", "deep/a/b/c.txt", "notes.txt"},
            out,
        )
        app_match = next(m for m in out["matches"] if m["file"] == "src/app.py")
        check(
            "search_text reports 1-based line/column and trimmed line",
            app_match["line"] == 2 and app_match["column"] == 10 and app_match["text"] == "x = 'needle'",
            app_match,
        )
        uni = next(m for m in out["matches"] if m["file"] == "notes.txt")
        check("search_text handles UTF-8 text", uni["line"] == 1 and uni["column"] == 5, uni)

        out = search_text(r"def\s+\w+", regex=True)
        names = sorted(m["file"] for m in out["matches"])
        check("search_regex matches def lines", names == ["src/app.py", "tests/test_app.py"], out)

        out = search_text("needle", filters=["src/**", "!src/lib/**"])
        check("search_text path filters", {m["file"] for m in out["matches"]} == {"src/app.py"}, out)

        out = search_text("needle", limit=1)
        check("search_text limit + truncated", len(out["matches"]) == 1 and out["truncated"] is True, out)

        bad = run_script(scripts["PY_FILE_SEARCH_TEXT"], [str(base), "([", "1", "[]", "10"])
        check("search_regex invalid regex exits non-zero", bad.returncode != 0 and "invalid regular expression" in bad.stdout, bad.stdout + bad.stderr)

        # ---- the chunked base64 file staging used by workspace_inject.runPy ----
        script_path = base / ".stage_test.py"
        script_code = "# -*- coding: utf-8 -*-\nimport sys\n# pad to force multiple chunks: " + ("x" * 700) + "\nprint('ok:' + ','.join(sys.argv[1:]))\n"
        script_bytes = script_code.encode("utf-8")
        encoded = base64.b64encode(script_bytes).decode("ascii")
        chunks = [encoded[i:i + 480] for i in range(0, len(encoded), 480)]
        staging_ok = len(chunks) > 1
        for index, chunk in enumerate(chunks):
            redirect = ">" if index == 0 else ">>"
            res = subprocess.run(
                ["sh", "-c", f"printf '%s' '{chunk}' | base64 -d {redirect} '{script_path}'"],
                capture_output=True,
                text=True,
                timeout=30,
            )
            staging_ok = staging_ok and res.returncode == 0
        run_res = subprocess.run(
            ["sh", "-c", f"python3 '{script_path}' '{base}' 'two words'"],
            capture_output=True,
            text=True,
            timeout=30,
        )
        check(
            "runPy chunked base64 staging restores the script bytes",
            staging_ok and script_path.read_bytes() == script_bytes,
            script_path.read_bytes()[:80],
        )
        check(
            "runPy staged script runs with quoted arguments",
            run_res.returncode == 0 and run_res.stdout.strip() == f"ok:{base},two words",
            run_res.stdout + run_res.stderr,
        )

    if failed:
        print(f"FAILED: {failed}")
        return 1
    print("all inject script checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
