// Runs in the MAIN world of the ModelScope workspace web-IDE iframe
// (https://www.modelscope.cn/notebook/main.html*). It drives the embedded
// VS Code workbench through window.__hermes (core services), executing
// files/commands inside the user's own browser session. No cookies are read
// here and no network requests are made; results only travel back through
// the extension's own message passing.
(() => {
  if (window.__wmcIdeInstalled) return;
  window.__wmcIdeInstalled = true;

  const TAG = "wmc-ide";
  const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const withTimeout = (promise, ms) =>
    Promise.race([Promise.resolve(promise).catch(() => null), sleep(ms).then(() => null)]);

  function clean(text) {
    return String(text).replace(ANSI, "").replace(/\r/g, "");
  }

  function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\"'\"'") + "'";
  }

  function b64ToUtf8(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function utf8ToB64(text) {
    const bytes = new TextEncoder().encode(String(text));
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  async function getCtx() {
    for (let i = 0; i < 300; i += 1) {
      const hermes = window.__hermes;
      const wb = hermes && hermes.workbench;
      if (wb && typeof wb.getServices === "function") {
        try {
          const services = await wb.getServices();
          if (services) return { hermes, wb, services };
        } catch {
          /* workbench still loading */
        }
      }
      await sleep(100);
    }
    throw new Error("hermes workbench not ready in this frame");
  }

  // core-browser's parseProvider(e) calls e() to get the string service id:
  //   parseProvider(e, t) { let i = e(); ... return this.core.get(i); }
  async function coreService(ctx, id) {
    if (!ctx.wb || typeof ctx.wb.getCoreService !== "function") return null;
    return await ctx.wb.getCoreService(() => id);
  }

  async function resolveTerminalService(ctx) {
    for (const id of ["terminalService", "terminalInstanceService", "terminalGroupService"]) {
      try {
        const candidate = await coreService(ctx, id);
        if (candidate) return candidate;
      } catch {
        /* try next */
      }
    }
    throw new Error("terminalService not found via workbench.getCoreService");
  }

  async function resolveCommandService(ctx) {
    try {
      return await coreService(ctx, "commandService");
    } catch {
      return null;
    }
  }

  const terminals = new Map(); // session id -> { inst, buffer, attached, ready }
  let sessionSeq = 0;

  function attachData(rec) {
    if (rec.attached) return;
    rec.attached = true;
    const inst = rec.inst;
    try {
      const subscribe =
        typeof inst.onWillData === "function"
          ? inst.onWillData.bind(inst)
          : typeof inst.onData === "function"
            ? inst.onData.bind(inst)
            : null;
      if (subscribe) {
        const disposable = subscribe((chunk) => {
          rec.buffer += chunk;
          if (rec.buffer.length > 4_000_000) rec.buffer = rec.buffer.slice(-2_000_000);
          // Event-driven completion: do not rely on page timers or on
          // xterm write-buffer callbacks (both are throttled/deferred in
          // background tabs, where the workspace tab usually lives while the
          // agent UI is in front). onWillData fires synchronously when the
          // process data reaches TerminalInstance, before xterm parses it.
          if (rec.onChunk) {
            try {
              rec.onChunk();
            } catch {
              /* ignore */
            }
          }
        });
        if (disposable && typeof disposable.dispose === "function") rec.disposable = disposable;
      }
    } catch (err) {
      rec.attachError = String(err && err.message ? err.message : err);
    }
  }

  function terminalInstances(ts) {
    try {
      if (Array.isArray(ts.instances)) return ts.instances;
      if (typeof ts.getInstances === "function") return ts.getInstances() || [];
    } catch {
      /* ignore */
    }
    return [];
  }

  function activeTerminalInstance(ts) {
    try {
      if (ts.activeInstance) return ts.activeInstance;
      if (typeof ts.getActiveInstance === "function") return ts.getActiveInstance();
    } catch {
      /* ignore */
    }
    return null;
  }

  // Like JetBrains' MCP terminal tab: prefer a dedicated terminal instance for
  // the bridge so the user's active terminal (cwd, foreground process, echo,
  // history, scrollback) is never typed into. Falls back to the active
  // instance only if creating a new one fails.
  async function createInstance(ctx, ts) {
    try {
      if (ts.whenConnected && typeof ts.whenConnected.then === "function") {
        await withTimeout(ts.whenConnected, 3000);
      }
    } catch {
      /* ignore */
    }
    const known = new Set(terminalInstances(ts));
    // Preferred path in the ModelScope web IDE: terminalService.createTerminal()
    // creates a fresh terminal (it does not become the active one, which is
    // fine — we talk to it directly). workbench.action.terminal.new is not
    // registered in this workbench and its executeCommand promise can stay
    // pending forever, so it is only a last-resort fallback.
    if (typeof ts.createTerminal === "function") {
      try {
        const direct = await withTimeout(ts.createTerminal({}), 8000);
        if (direct) return { inst: direct, dedicated: !known.has(direct) };
      } catch {
        /* fall through */
      }
    }
    const cmd = await resolveCommandService(ctx);
    let created = false;
    if (cmd && typeof cmd.executeCommand === "function") {
      try {
        await withTimeout(cmd.executeCommand("workbench.action.terminal.new"), 2000);
        created = true;
      } catch {
        /* ignore */
      }
    }
    if (created) {
      for (let i = 0; i < 20; i += 1) {
        const list = terminalInstances(ts);
        const fresh = list.find((item) => !known.has(item));
        if (fresh) return { inst: fresh, dedicated: true };
        const active = activeTerminalInstance(ts);
        if (active && !known.has(active)) return { inst: active, dedicated: true };
        await sleep(100);
      }
    }
    if (typeof ts.getActiveOrCreateInstance === "function") {
      try {
        const direct = await withTimeout(ts.getActiveOrCreateInstance(), 6000);
        if (direct) return { inst: direct, dedicated: !known.has(direct) };
      } catch {
        /* ignore */
      }
    }
    const active = activeTerminalInstance(ts);
    if (active) return { inst: active, dedicated: false };
    throw new Error("could not create web-IDE terminal instance");
  }

  async function initTerminal(rec) {
    if (rec.ready) return;
    const inst = rec.inst;
    try {
      if (inst.processReady && typeof inst.processReady.then === "function") {
        await Promise.race([inst.processReady, sleep(10000)]);
      }
    } catch {
      /* ignore */
    }
    await sleep(400);
    try {
      if (typeof inst.sendText === "function") {
        // Only for a dedicated bridge terminal: keep tool plumbing out of the
        // user's shell history. Never touch echo/tty modes here — if the
        // fallback shared the user's terminal, that would change their session.
        if (rec.dedicated) await inst.sendText("unset HISTFILE 2>/dev/null; set +o history 2>/dev/null", true);
      }
    } catch {
      /* ignore */
    }
    await sleep(200);
    rec.buffer = "";
    rec.ready = true;
  }

  async function ensureSession(ctx, ts, requestedId) {
    const id = requestedId || "wmc-main";
    let rec = terminals.get(id);
    if (rec) return { id, rec };
    const { inst, dedicated } = await createInstance(ctx, ts);
    rec = { inst, buffer: "", attached: false, ready: false, dedicated };
    terminals.set(id, rec);
    attachData(rec);
    await initTerminal(rec);
    return { id, rec };
  }

  function escapeRe(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // The command runs in a fresh `bash -c` under coreutils `timeout`, which
  // enforces the deadline inside the container (no dependence on browser
  // timers, which are throttled in background tabs). The inner exit status
  // 124 (timeout's own "timed out" code) is remapped to 125 so that only a
  // real timeout yields 124 from `timeout`.
  const INNER_RUNNER =
    '__wmc_cmd="$1"; set --; eval "$__wmc_cmd"; __rc=$?; unset __wmc_cmd; ' +
    '[ "$__rc" -eq 124 ] && __rc=125; exit $__rc';

  // Runs one shell line in the bridge terminal and captures its output with
  // random begin/end markers. The command text is base64-encoded so that
  // quotes, comments, newlines and syntax errors in it cannot break the
  // wrapper line itself. Echo is left enabled (no persistent stty changes);
  // the echo of the wrapper line contains the begin marker once, and printf
  // prints it again after the line is parsed, so lastIndexOf(begin) picks the
  // real start of the output. Completion is detected from the onData event
  // directly (no polling timers).
  function execInRecNow(rec, command, timeoutMs) {
    return new Promise((resolve) => {
      const inst = rec.inst;
      if (typeof inst.sendText !== "function") {
        resolve({ output: "", exit_code: null, timed_out: false, error: "terminal instance has no sendText" });
        return;
      }
      const timeoutSec = Math.max(1, Math.ceil((timeoutMs || 30000) / 1000));
      const nonce = Math.random().toString(36).slice(2, 10);
      const begin = `__WMC_B_${nonce}__`;
      const end = `__WMC_E_${nonce}_`;
      const timeoutToken = `__WMC_T_${nonce}__`;
      const encoded = utf8ToB64(String(command));
      const line =
        `printf '%s' ${shellQuote(begin)}; ` +
        `( timeout -k 2 ${timeoutSec}s bash -c ${shellQuote(INNER_RUNNER)} wmc "$(printf '%s' ${shellQuote(encoded)} | base64 -d)" ); ` +
        `__wmc_rc=$?; [ "$__wmc_rc" -eq 124 ] && printf '%s' ${shellQuote(timeoutToken)}; ` +
        `printf ${shellQuote(end + "%s__")} "$__wmc_rc"; unset __wmc_rc`;
      const endRe = new RegExp(escapeRe(end) + "(\\d+)__");
      let settled = false;
      let deadlineTimer = null;
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        deadlineTimer = null;
        rec.onChunk = null;
        resolve(payload);
      };
      const extract = (text) => {
        const m = endRe.exec(text);
        if (m) {
          const pre = text.slice(0, m.index);
          const bi = pre.lastIndexOf(begin);
          if (bi >= 0) {
            let out = pre.slice(bi + begin.length);
            let timedOut = false;
            if (out.includes(timeoutToken)) {
              timedOut = true;
              out = out.split(timeoutToken).join("");
            }
            return { complete: true, output: clean(out), exit_code: Number(m[1]), timed_out: timedOut };
          }
          return { complete: true, overflow: true };
        }
        return { complete: false };
      };
      const check = () => {
        if (settled) return;
        const got = extract(rec.buffer);
        if (!got.complete) return;
        if (got.overflow) {
          finish({ output: "", exit_code: null, timed_out: false, error: "output exceeded bridge capture buffer (4 MB); redirect to a file or reduce output" });
          return;
        }
        finish({ output: got.output, exit_code: got.exit_code, timed_out: got.timed_out });
      };
      rec.buffer = "";
      rec.onChunk = check;
      // Safety net only: the real timeout is enforced by `timeout` in the
      // container. This fires only if terminal output never arrives at all.
      deadlineTimer = setTimeout(() => {
        if (settled) return;
        try {
          Promise.resolve(inst.sendText("\u0003", false)).catch(() => {});
        } catch {
          /* ignore */
        }
        finish({ output: "", exit_code: null, timed_out: true, error: "bridge timeout waiting for terminal output" });
      }, (timeoutSec + 30) * 1000);
      try {
        Promise.resolve(inst.sendText(line, true))
          .catch((err) => {
            finish({ output: "", exit_code: null, timed_out: false, error: String(err && err.message ? err.message : err) });
          });
      } catch (err) {
        finish({ output: "", exit_code: null, timed_out: false, error: String(err && err.message ? err.message : err) });
      }
    });
  }

  // Serialize jobs per session: a content-script page timeout must never let a
  // second job clobber the buffer of a job that is still running.
  function execInRec(rec, command, timeoutMs) {
    const task = () => execInRecNow(rec, command, timeoutMs);
    const run = rec.chain ? rec.chain.then(task, task) : task();
    rec.chain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async function termExec(args, timeoutOverride) {
    const ctx = await getCtx();
    const ts = await resolveTerminalService(ctx);
    const { id, rec } = await ensureSession(ctx, ts, args.session_id);
    const timeoutMs = (Number(timeoutOverride || args.timeout || 30) || 30) * 1000;
    const res = await execInRec(rec, String(args.command || ""), timeoutMs);
    return {
      session_id: id,
      output: res.output || "",
      exit_code: res.exit_code == null ? null : res.exit_code,
      timed_out: Boolean(res.timed_out),
      ...(res.error ? { error: res.error } : {}),
    };
  }

  async function commandOutput(command, timeout) {
    return await termExec({ command, timeout }, timeout || 30);
  }

  // Runs a multi-line Python script in the container's python3. Terminal
  // lines are single-line and stay short (the tty canonical line buffer is
  // ~4 KiB), so the script is base64-encoded in chunks and appended to a
  // temp file, executed, and removed.
  async function runPy(script, args, timeoutSec) {
    const encoded = utf8ToB64(script);
    const nonce = Math.random().toString(36).slice(2, 10);
    const scriptPath = `/tmp/.wmc_py_${nonce}.py`;
    const chunkSize = 1500; // multiple of 4; command line stays well under the ~4 KiB tty line limit
    for (let i = 0; i < encoded.length; i += chunkSize) {
      const chunk = encoded.slice(i, i + chunkSize);
      const redirect = i === 0 ? ">" : ">>";
      const res = await commandOutput(
        `printf '%s' ${shellQuote(chunk)} | base64 -d ${redirect} ${scriptPath}`,
        15,
      );
      if (res.exit_code !== 0) {
        await commandOutput(`rm -f ${scriptPath}`, 10);
        throw new Error(`python helper staging failed (exit ${res.exit_code}): ${String(res.output || "").slice(0, 200)}`);
      }
    }
    const quotedArgs = (args || []).map((arg) => " " + shellQuote(arg)).join("");
    const command = `python3 ${scriptPath}${quotedArgs}; rc=$?; rm -f ${scriptPath}; exit $rc`;
    return await commandOutput(command, timeoutSec || 30);
  }

  function parseJsonOutput(output, what) {
    const text = String(output || "").trim();
    const lines = text.split("\n").filter((line) => line.trim());
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        /* keep looking */
      }
    }
    throw new Error(`${what} returned unparseable output: ${text.slice(0, 300)}`);
  }

  // Python helper scripts (String.raw keeps Python escapes intact).
  const PY_DIR_TREE = String.raw`import os, sys

root = sys.argv[1]
max_depth = int(sys.argv[2])
limit = int(sys.argv[3]) if len(sys.argv) > 3 else 2000

if not os.path.isdir(root):
    print("directory not found: " + root)
    sys.exit(3)

state = {"count": 0, "cut": False}
out = [root if root != "." else "."]

def walk(path, prefix, depth):
    if state["cut"]:
        return
    try:
        with os.scandir(path) as it:
            entries = list(it)
    except OSError as exc:
        out.append(prefix + "[error: " + exc.__class__.__name__ + "]")
        return
    entries.sort(key=lambda e: (not e.is_dir(follow_symlinks=False), e.name.lower()))
    for index, entry in enumerate(entries):
        if state["count"] >= limit:
            state["cut"] = True
            out.append(prefix + "... (truncated)")
            return
        state["count"] += 1
        last = index == len(entries) - 1
        branch = "└── " if last else "├── "
        is_dir = entry.is_dir(follow_symlinks=False)
        name = entry.name + ("/" if is_dir else "")
        out.append(prefix + branch + name)
        if is_dir and depth + 1 < max_depth:
            walk(entry.path, prefix + ("    " if last else "│   "), depth + 1)
            if state["cut"]:
                return

if max_depth > 0:
    walk(root, "", 0)

print("\n".join(out))
if state["cut"]:
    print("... (truncated at " + str(limit) + " entries)")
`;

  const PY_FILE_SEARCH = String.raw`import json, os, re, sys

root = sys.argv[1]
pattern = sys.argv[2]
filters = json.loads(sys.argv[3]) if len(sys.argv) > 3 else []
limit = int(sys.argv[4]) if len(sys.argv) > 4 else 100

def glob_to_re(pattern):
    out = []
    i = 0
    n = len(pattern)
    while i < n:
        c = pattern[i]
        if c == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                if i + 2 < n and pattern[i + 2] == "/":
                    out.append("(?:.*/)?")
                    i += 3
                else:
                    out.append(".*")
                    i += 2
            else:
                out.append("[^/]*")
                i += 1
        elif c == "?":
            out.append("[^/]")
            i += 1
        elif c == "[":
            j = i + 1
            if j < n and pattern[j] in "!^":
                j += 1
            if j < n and pattern[j] == "]":
                j += 1
            while j < n and pattern[j] != "]":
                j += 1
            if j >= n:
                out.append(re.escape(c))
                i += 1
            else:
                body = pattern[i + 1:j]
                if body.startswith("!"):
                    body = "^" + body[1:]
                out.append("[" + body + "]")
                i = j + 1
        else:
            out.append(re.escape(c))
            i += 1
    return re.compile("^" + "".join(out) + "$")

def normalize(pat):
    p = pat.strip().replace("\\", "/")
    if not p:
        return ""
    while p.startswith("./"):
        p = p[2:]
    if p.startswith("/"):
        p = p[1:]
    if p.endswith("/"):
        p += "**"
    if "/" not in p and p != "**":
        p = "**/" + p
    return p

pattern = normalize(pattern)
if not pattern:
    print(json.dumps({"error": "empty pattern"}))
    sys.exit(2)
pattern_re = glob_to_re(pattern)
include_res = []
exclude_res = []
for item in filters:
    neg = item.strip().startswith("!")
    pat = normalize(item.strip()[1:] if neg else item.strip())
    if not pat:
        continue
    (exclude_res if neg else include_res).append(glob_to_re(pat))

root = root or "."
files = []
truncated = False
for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = sorted(d for d in dirnames if d != ".git")
    filenames.sort()
    for name in filenames:
        rel = os.path.relpath(os.path.join(dirpath, name), root).replace(os.sep, "/")
        if not pattern_re.match(rel):
            continue
        if include_res and not any(r.match(rel) for r in include_res):
            continue
        if any(r.match(rel) for r in exclude_res):
            continue
        if len(files) >= limit:
            truncated = True
            break
        files.append(rel)
    if truncated:
        break
print(json.dumps({"files": files, "truncated": truncated}, ensure_ascii=False))
`;

  const PY_FILE_SEARCH_TEXT = String.raw`import json, os, re, sys

root = sys.argv[1]
query = sys.argv[2]
is_regex = sys.argv[3] == "1"
filters = json.loads(sys.argv[4]) if len(sys.argv) > 4 else []
limit = int(sys.argv[5]) if len(sys.argv) > 5 else 100

def glob_to_re(pattern):
    out = []
    i = 0
    n = len(pattern)
    while i < n:
        c = pattern[i]
        if c == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                if i + 2 < n and pattern[i + 2] == "/":
                    out.append("(?:.*/)?")
                    i += 3
                else:
                    out.append(".*")
                    i += 2
            else:
                out.append("[^/]*")
                i += 1
        elif c == "?":
            out.append("[^/]")
            i += 1
        elif c == "[":
            j = i + 1
            if j < n and pattern[j] in "!^":
                j += 1
            if j < n and pattern[j] == "]":
                j += 1
            while j < n and pattern[j] != "]":
                j += 1
            if j >= n:
                out.append(re.escape(c))
                i += 1
            else:
                body = pattern[i + 1:j]
                if body.startswith("!"):
                    body = "^" + body[1:]
                out.append("[" + body + "]")
                i = j + 1
        else:
            out.append(re.escape(c))
            i += 1
    return re.compile("^" + "".join(out) + "$")

def normalize(pat):
    p = pat.strip().replace("\\", "/")
    if not p:
        return ""
    while p.startswith("./"):
        p = p[2:]
    if p.startswith("/"):
        p = p[1:]
    if p.endswith("/"):
        p += "**"
    if "/" not in p and p != "**":
        p = "**/" + p
    return p

include_res = []
exclude_res = []
for item in filters:
    neg = item.strip().startswith("!")
    pat = normalize(item.strip()[1:] if neg else item.strip())
    if not pat:
        continue
    (exclude_res if neg else include_res).append(glob_to_re(pat))

def included(rel):
    if include_res and not any(r.match(rel) for r in include_res):
        return False
    if any(r.match(rel) for r in exclude_res):
        return False
    return True

try:
    rx = re.compile(query if is_regex else re.escape(query))
except re.error as exc:
    print("invalid regular expression: " + str(exc))
    sys.exit(2)

root = root or "."
matches = []
truncated = False
for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = sorted(d for d in dirnames if d != ".git")
    filenames.sort()
    for name in filenames:
        full = os.path.join(dirpath, name)
        rel = os.path.relpath(full, root).replace(os.sep, "/")
        if not included(rel):
            continue
        try:
            if os.path.getsize(full) > 2 * 1024 * 1024:
                continue
            with open(full, "rb") as fh:
                raw = fh.read()
        except OSError:
            continue
        if b"\x00" in raw[:8192]:
            continue
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = raw.decode("utf-8", "replace")
        for lineno, line in enumerate(text.splitlines(), 1):
            m = rx.search(line)
            if m:
                matches.append({"file": rel, "line": lineno, "column": m.start() + 1, "text": line.strip()[:500]})
                if len(matches) >= limit:
                    truncated = True
                    break
        if truncated:
            break
    if truncated:
        break
print(json.dumps({"matches": matches, "truncated": truncated}, ensure_ascii=False))
`;

  async function dirTree(args) {
    const path = String(args.path || ".");
    const maxDepth = Math.max(0, Math.min(50, Number(args.max_depth == null ? 3 : args.max_depth) || 0));
    const limit = Math.max(1, Math.min(20000, Number(args.limit) || 2000));
    const res = await runPy(PY_DIR_TREE, [path, String(maxDepth), String(limit)], args.timeout || 30);
    if (res.exit_code !== 0) throw new Error(res.output.trim() || `tree failed (exit ${res.exit_code})`);
    return { path, tree: res.output.replace(/\n+$/, "") };
  }

  async function fileSearch(args) {
    const root = String(args.root || ".");
    const pattern = String(args.pattern || "").trim();
    if (!pattern) throw new Error("pattern required");
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
    const limit = Math.max(1, Math.min(5000, Number(args.limit) || 100));
    const res = await runPy(PY_FILE_SEARCH, [root, pattern, JSON.stringify(paths), String(limit)], args.timeout || 30);
    if (res.exit_code !== 0) throw new Error(`file search failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
    return parseJsonOutput(res.output, "file_search");
  }

  async function fileSearchText(args) {
    const root = String(args.root || ".");
    const query = String(args.q == null ? "" : args.q);
    if (!query) throw new Error("q required");
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
    const limit = Math.max(1, Math.min(5000, Number(args.limit) || 100));
    const res = await runPy(
      PY_FILE_SEARCH_TEXT,
      [root, query, args.regex ? "1" : "0", JSON.stringify(paths), String(limit)],
      args.timeout || 30,
    );
    if (res.exit_code !== 0) throw new Error(`content search failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
    return parseJsonOutput(res.output, "file_search_text");
  }

  async function fileList(args) {
    const path = String(args.path || "/");
    const py = 'import os,json,sys; p=sys.argv[1]; print(json.dumps({"path":p,"entries":[{"name":e.name,"type":"dir" if e.is_dir(follow_symlinks=False) else "file"} for e in os.scandir(p)]}))';
    const res = await commandOutput(`python3 -c ${shellQuote(py)} ${shellQuote(path)}`, 25);
    if (res.exit_code !== 0) throw new Error(`list failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
    const lines = res.output.trim().split("\n");
    return JSON.parse(lines[lines.length - 1]);
  }

  async function fileRead(args) {
    const path = String(args.path || "");
    if (!path) throw new Error("path required");
    const q = shellQuote(path);
    const res = await commandOutput(`if [ -f ${q} ]; then base64 < ${q} | tr -d '\\n'; else echo __WMC_NO_FILE__; exit 3; fi`, 30);
    if (res.exit_code === 3) throw new Error(`not a file: ${path}`);
    if (res.exit_code !== 0) throw new Error(`read failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
    const b64 = res.output.replace(/\s+/g, "");
    return { content: b64ToUtf8(b64) };
  }

  async function fileWrite(args) {
    const path = String(args.path || "");
    if (!path) throw new Error("path required");
    const content = args.content == null ? "" : String(args.content);
    const b64 = utf8ToB64(content);
    const q = shellQuote(path);
    // Keep each terminal command line well under the ~4 KiB tty canonical line
    // limit; larger chunks risk being truncated or echoed back in huge amounts.
    const chunkSize = 2000;
    if (b64.length <= chunkSize) {
      const res = await commandOutput(`printf '%s' ${shellQuote(b64)} | base64 -d > ${q}`, 30);
      if (res.exit_code !== 0) throw new Error(`write failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
    } else {
      let first = true;
      for (let i = 0; i < b64.length; i += chunkSize) {
        const chunk = b64.slice(i, i + chunkSize);
        const cmd = `printf '%s' ${shellQuote(chunk)} | base64 -d ${first ? ">" : ">>"} ${q}`;
        const res = await commandOutput(cmd, 30);
        if (res.exit_code !== 0) throw new Error(`write failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
        first = false;
      }
    }
    return { ok: true, path };
  }

  async function termSessions() {
    const sessions = [];
    for (const [id, rec] of terminals.entries()) {
      let title = "";
      let instanceId = null;
      try {
        title = rec.inst.title || rec.inst.processName || "";
        instanceId = rec.inst.instanceId == null ? null : rec.inst.instanceId;
      } catch {
        /* ignore */
      }
      sessions.push({ id, title, instance_id: instanceId });
    }
    return { sessions };
  }

  async function termKill(args) {
    const id = String(args.id || "");
    const rec = terminals.get(id);
    if (!rec) return { status: 404 };
    terminals.delete(id);
    try {
      if (rec.disposable && typeof rec.disposable.dispose === "function") rec.disposable.dispose();
    } catch {
      /* ignore */
    }
    try {
      if (typeof rec.inst.dispose === "function") rec.inst.dispose();
      else if (typeof rec.inst.sendText === "function") rec.inst.sendText("exit", true);
    } catch {
      /* ignore */
    }
    return { status: 200 };
  }

  function snapshot() {
    return {
      href: location.href,
      title: document.title,
      text: (document.body && document.body.innerText ? document.body.innerText : "").slice(0, 20000),
    };
  }

  async function probe() {
    const info = {
      href: location.href,
      title: document.title,
      hasHermes: Boolean(window.__hermes),
      hermesKeys: window.__hermes ? Object.keys(window.__hermes) : [],
    };
    try {
      const ctx = await getCtx();
      info.workbenchKeys = Object.keys(ctx.wb);
      info.servicesKeys = Object.keys(ctx.services || {});
      const rawIds = ctx.services && ctx.services.serviceIds;
      let ids = [];
      if (rawIds && typeof rawIds.keys === "function") ids = Array.from(rawIds.keys());
      else if (rawIds && typeof rawIds === "object") ids = Object.keys(rawIds);
      info.serviceIdCount = ids.length;

      async function inspect(name) {
        try {
          const svc = await ctx.wb.getCoreService(() => name);
          if (!svc) return { missing: true };
          const proto = Object.getPrototypeOf(svc);
          return {
            type: typeof svc,
            keys: Object.keys(svc).slice(0, 60),
            proto: proto ? Object.getOwnPropertyNames(proto).slice(0, 120) : [],
          };
        } catch (err) {
          return { missing: true, error: String(err && err.message ? err.message : err).slice(0, 160) };
        }
      }

      info.core = {};
      for (const name of ["terminalService", "terminalProfileService", "commandService", "fileService", "notebookService", "editorService"]) {
        info.core[name] = await inspect(name);
      }

      try {
        const ts = await ctx.wb.getCoreService(() => "terminalService");
        info.terminalState = {
          support: ts && ts.isProcessSupportRegistered,
          connection: ts && ts.connectionState,
          count: ts && Array.isArray(ts.instances) ? ts.instances.length : -1,
          active: Boolean(ts && ts.activeInstance),
        };
        if (ts && info.terminalState.count === 0) {
          let tinst = null;
          if (typeof ts.getActiveOrCreateInstance === "function") {
            tinst = await withTimeout(ts.getActiveOrCreateInstance(), 6000);
          }
          if (!tinst) {
            const cmd = await ctx.wb.getCoreService(() => "commandService");
            await withTimeout(cmd.executeCommand("workbench.action.terminal.new"), 3000);
          }
          await sleep(1500);
          info.createdVia = tinst ? "getActiveOrCreateInstance" : "command";
          info.terminalState.afterCreateCount = Array.isArray(ts.instances) ? ts.instances.length : -1;
          info.terminalState.afterCreateActive = Boolean(ts.activeInstance);
        }
        const inst = ts && (ts.activeInstance || (ts.instances && ts.instances[0]));
        if (inst) {
          const proto = Object.getPrototypeOf(inst);
          info.instance = {
            keys: Object.keys(inst).slice(0, 80),
            proto: proto ? Object.getOwnPropertyNames(proto).slice(0, 120) : [],
            onDataType: typeof inst.onData,
            sendTextType: typeof inst.sendText,
            title: inst.title,
            instanceId: inst.instanceId,
          };
          let data = "";
          let dispose = null;
          try {
            if (typeof inst.onData === "function") dispose = inst.onData((chunk) => { data += chunk; });
          } catch (err) {
            info.onDataErr = String(err && err.message ? err.message : err);
          }
          if (typeof inst.sendText === "function") {
            try {
              inst.sendText("echo __WMC_PROBE_OK__", true);
            } catch (err) {
              info.sendErr = String(err && err.message ? err.message : err);
            }
          }
          await sleep(2500);
          info.probeData = clean(data).slice(0, 500);
          try {
            if (dispose && typeof dispose.dispose === "function") dispose.dispose();
          } catch {
            /* ignore */
          }
        }
      } catch (err) {
        info.terminalErr = String(err && err.message ? err.message : err);
      }
    } catch (err) {
      info.error = String(err && err.message ? err.message : err);
    }
    return info;
  }

  async function runJob(action, args) {
    switch (action) {
      case "probe":
        return probe();
      case "term_exec": {
        const sessionId = args.session_id || "wmc-main";
        return termExec({ ...args, session_id: sessionId });
      }
      case "term_sessions":
        return termSessions();
      case "term_kill":
        return termKill(args);
      case "file_list":
        return fileList(args);
      case "file_read":
        return fileRead(args);
      case "file_write":
        return fileWrite(args);
      case "dir_tree":
        return dirTree(args);
      case "file_search":
        return fileSearch(args);
      case "file_search_text":
        return fileSearchText(args);
      case "snapshot":
        return snapshot();
      default:
        throw new Error("unknown action: " + action);
    }
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.source !== TAG || data.kind !== "request") return;
    const { id, action, args } = data;
    Promise.resolve()
      .then(() => runJob(action, args || {}))
      .then((result) => {
        window.postMessage({ source: TAG, kind: "response", id, ok: true, result }, "*");
      })
      .catch((error) => {
        window.postMessage({ source: TAG, kind: "response", id, ok: false, error: String(error && error.message ? error.message : error) }, "*");
      });
  });
})();
