// IDE tool surface for the in-browser MCP server.
//
// Tool names, parameters and result shapes follow the common IDE MCP shape
// used by JetBrains IDEs (read_file, create_new_file, list_directory_tree,
// search_file, search_text, search_regex, apply_patch,
// execute_terminal_command) and are implemented on top of the workspace web
// IDE primitives (file_read / file_write / term_exec and the adapter actions
// dir_tree / file_search / file_search_text).
//
// Pure extension-side logic: every handler takes (args, exec) so it can be
// unit-tested with a fake exec and reused by another transport later.
// Exposes globalThis.WmcTools.
(function (root) {
  "use strict";

  const DEFAULT_READ_LINES = 2000;
  // Terminal defaults mirror JetBrains' MCP server Constants.kt / truncateText:
  // LONG_TIMEOUT_MILLISECONDS_VALUE, MAX_LINES_COUNT_VALUE, TruncateMode.START.
  const DEFAULT_TERMINAL_TIMEOUT_MS = 60000;
  const MAX_TERMINAL_TIMEOUT_MS = 3600000;
  const DEFAULT_TERMINAL_MAX_LINES = 1000;
  const TRUNCATED_MARKER = "<<<...content truncated...>>>";
  const MAX_TEXT_LENGTH = 64 * 1024;
  const DEFAULT_SEARCH_LIMIT = 100;
  const MAX_SEARCH_LIMIT = 5000;
  const TERM_SESSION = "wmc-main";
  const EXISTS_MARKER = "__WMC_EXISTS__";
  // Process-mode (executeInShell=false) launcher: executes argv[1:] directly via
  // execvp, without shell parsing/expansion/builtins/env-assignment semantics.
  const EXEC_HELPER_PY =
    "import os, sys\n" +
    "try:\n" +
    "    os.execvp(sys.argv[1], sys.argv[1:])\n" +
    "except OSError as exc:\n" +
    "    sys.stderr.write(\"Can't execute command line: \" + str(exc) + \"\\n\")\n" +
    "    sys.exit(126)\n";

  const PROJECT_PATH_SCHEMA = {
    type: "string",
    description:
      "Path to the project root inside the workspace container. Optional; when omitted, paths are relative to the IDE workspace root (the folder open in the workspace IDE).",
  };

  function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\"'\"'") + "'";
  }

  function trimTrailingSlashes(path) {
    return String(path).replace(/\/+$/, "");
  }

  // ------------------------------------------------------------------ //
  // path helpers
  // ------------------------------------------------------------------ //

  // Normalizes a path relative to the project root and rejects anything that
  // would escape it.
  function normalizeProjectPath(path) {
    const raw = String(path == null ? "" : path).replace(/\\/g, "/");
    if (!raw.trim()) throw new Error("path is required");
    if (raw.startsWith("/")) throw new Error(`path must be relative to the project root: ${path}`);
    const out = [];
    for (const part of raw.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!out.length) throw new Error(`path escapes the project directory: ${path}`);
        out.pop();
        continue;
      }
      out.push(part);
    }
    if (!out.length) throw new Error(`path is empty: ${path}`);
    return out.join("/");
  }

  // For write operations (create_new_file, apply_patch): the result must stay
  // inside the project directory.
  function projectFilePath(projectPath, path) {
    const raw = String(path == null ? "" : path);
    if (!raw.trim()) throw new Error("path is required");
    if (raw.startsWith("/")) {
      if (!projectPath) {
        throw new Error(`absolute paths are not allowed without projectPath; use a path relative to the project root: ${raw}`);
      }
      const base = trimTrailingSlashes(projectPath);
      if (raw !== base && !raw.startsWith(base + "/")) {
        throw new Error(`path is outside the project directory: ${raw}`);
      }
      return raw;
    }
    const rel = normalizeProjectPath(raw);
    return projectPath ? `${trimTrailingSlashes(projectPath)}/${rel}` : rel;
  }

  // For read operations: relative paths are anchored at projectPath when given,
  // absolute paths and '..' are passed through (matching JetBrains read_file).
  function readFilePath(projectPath, path) {
    const raw = String(path == null ? "" : path);
    if (!raw.trim()) throw new Error("file_path is required");
    if (raw.startsWith("/")) return raw;
    return projectPath ? `${trimTrailingSlashes(projectPath)}/${raw}` : raw;
  }

  function dirnameOf(path) {
    const index = String(path).lastIndexOf("/");
    if (index < 0) return ".";
    if (index === 0) return "/";
    return String(path).slice(0, index);
  }

  // ------------------------------------------------------------------ //
  // file content helpers
  // ------------------------------------------------------------------ //

  function splitFileContent(content) {
    const text = String(content == null ? "" : content);
    if (!text.length) return { lines: [], hasTrailingNewline: false };
    const hasTrailingNewline = text.endsWith("\n");
    const body = hasTrailingNewline ? text.slice(0, -1) : text;
    return { lines: body.split("\n"), hasTrailingNewline };
  }

  function joinFileContent(lines, hasTrailingNewline) {
    if (!lines.length) return "";
    return lines.join("\n") + (hasTrailingNewline ? "\n" : "");
  }

  function formatNumberedLines(lines, firstLineNumber) {
    const width = Math.max(4, String(firstLineNumber + lines.length - 1).length);
    return lines
      .map((line, index) => `${String(firstLineNumber + index).padStart(width)} | ${line}`)
      .join("\n");
  }

  function clampInt(value, fallback, min, max) {
    if (value === undefined || value === null) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(n)));
  }

  // ------------------------------------------------------------------ //
  // terminal helpers
  // ------------------------------------------------------------------ //

  // Mirrors JetBrains mcp-server util/text.util.kt truncateText():
  //   START  (default) keeps the first maxLinesCount-1 lines, marker at the end
  //   END    keeps the last maxLinesCount-1 lines, marker at the start
  //   MIDDLE keeps maxLinesCount/2 first + maxLinesCount/2-1 last lines
  //   NONE   disables line truncation
  // plus an overall 64 KiB text cap.
  function truncateText(text, maxLinesCount, truncateMode, maxTextLength) {
    const limit = maxLinesCount === undefined ? DEFAULT_TERMINAL_MAX_LINES : maxLinesCount;
    if (!Number.isInteger(limit) || limit <= 2) throw new Error("maxLinesCount must be greater than 2");
    const mode = truncateMode || "START";
    const source = String(text == null ? "" : text);
    const lines = source.split("\n");
    let clipped;
    if (lines.length <= limit) {
      clipped = source;
    } else if (mode === "START") {
      clipped = lines.slice(0, limit - 1).concat(TRUNCATED_MARKER).join("\n");
    } else if (mode === "END") {
      clipped = [TRUNCATED_MARKER].concat(lines.slice(-(limit - 1))).join("\n");
    } else if (mode === "MIDDLE") {
      const head = Math.floor(limit / 2);
      const tailCount = head - 1;
      const tail = tailCount > 0 ? lines.slice(-tailCount) : [];
      clipped = lines.slice(0, head).concat(TRUNCATED_MARKER, tail).join("\n");
    } else {
      clipped = source;
    }
    const maxLen = maxTextLength === undefined ? MAX_TEXT_LENGTH : maxTextLength;
    if (clipped.length <= maxLen) return clipped;
    return clipped.slice(0, maxLen) + TRUNCATED_MARKER;
  }

  // Splits a command line into argv the way the JetBrains MCP terminal tool
  // does (ParametersListUtil.parse): whitespace separates words, single and
  // double quotes group, backslash escapes the next character. No shell
  // expansion, operators, globbing or variable substitution is applied.
  function parseCommandLine(command) {
    const source = String(command == null ? "" : command);
    const argv = [];
    let current = "";
    let hasToken = false;
    let mode = "plain";
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i];
      if (mode === "plain") {
        if (/\s/.test(ch)) {
          if (hasToken) {
            argv.push(current);
            current = "";
            hasToken = false;
          }
        } else if (ch === "'") {
          mode = "single";
          hasToken = true;
        } else if (ch === '"') {
          mode = "double";
          hasToken = true;
        } else if (ch === "\\") {
          if (i + 1 < source.length) {
            i += 1;
            current += source[i];
            hasToken = true;
          }
        } else {
          current += ch;
          hasToken = true;
        }
      } else if (mode === "single") {
        if (ch === "'") mode = "plain";
        else current += ch;
      } else {
        if (ch === '"') mode = "plain";
        else if (ch === "\\" && i + 1 < source.length) {
          i += 1;
          current += source[i];
        } else current += ch;
      }
    }
    if (hasToken) argv.push(current);
    return argv;
  }

  // ------------------------------------------------------------------ //
  // apply_patch parsing
  // ------------------------------------------------------------------ //

  function popTrailingArtifact(lines) {
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines;
  }

  // Codex apply_patch format:
  //   *** Begin Patch
  //   *** Add File: path
  //   +line
  //   *** Update File: path
  //   *** Move to: newpath          (optional)
  //   @@ optional section hint
  //    context
  //   -removed
  //   +added
  //   *** Delete File: path
  //   *** End Patch
  function parseCodexPatch(text) {
    const lines = popTrailingArtifact(String(text).replace(/\r\n/g, "\n").split("\n"));
    let i = 0;
    while (i < lines.length && lines[i].trim() === "") i += 1;
    if (i >= lines.length || lines[i].trim() !== "*** Begin Patch") {
      throw new Error("Invalid patch: expected '*** Begin Patch'");
    }
    i += 1;
    const ops = [];
    let current = null;

    const finishHunk = () => {
      if (current && current.type === "update" && current.hunk) {
        current.hunks.push(current.hunk);
        current.hunk = null;
      }
    };
    const finishOp = () => {
      finishHunk();
      if (current) {
        ops.push(current);
        current = null;
      }
    };

    for (; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (trimmed === "*** End Patch") {
        finishOp();
        return ops;
      }
      if (line.startsWith("*** Add File:")) {
        finishOp();
        current = { type: "add", path: line.slice("*** Add File:".length).trim(), lines: [] };
        continue;
      }
      if (line.startsWith("*** Delete File:")) {
        finishOp();
        current = { type: "delete", path: line.slice("*** Delete File:".length).trim() };
        continue;
      }
      if (line.startsWith("*** Update File:")) {
        finishOp();
        current = {
          type: "update",
          path: line.slice("*** Update File:".length).trim(),
          moveTo: null,
          hunks: [],
          hunk: null,
        };
        continue;
      }
      if (line.startsWith("*** Move to:") && current && current.type === "update") {
        current.moveTo = line.slice("*** Move to:".length).trim();
        continue;
      }
      if (line.startsWith("*** End of File")) continue;
      if (!current) continue;
      if (current.type === "add") {
        if (line.startsWith("+")) current.lines.push(line.slice(1));
        else throw new Error(`Invalid add-file line: ${line}`);
        continue;
      }
      if (current.type === "update") {
        if (line.startsWith("@@")) {
          finishHunk();
          current.hunk = { oldLines: [], newLines: [] };
          continue;
        }
        if (!current.hunk) {
          if (line === "") continue;
          throw new Error(`Invalid patch: unexpected line before first hunk: ${line}`);
        }
        const ch = line[0];
        if (ch === "+") current.hunk.newLines.push(line.slice(1));
        else if (ch === "-") current.hunk.oldLines.push(line.slice(1));
        else if (ch === " ") {
          current.hunk.oldLines.push(line.slice(1));
          current.hunk.newLines.push(line.slice(1));
        } else if (line === "") {
          current.hunk.oldLines.push("");
          current.hunk.newLines.push("");
        } else {
          throw new Error(`Invalid hunk line: ${line}`);
        }
      }
    }
    throw new Error("Invalid patch: missing '*** End Patch'");
  }

  // Unified git diff format (single or multiple files).
  function parseUnifiedPatch(text) {
    const lines = popTrailingArtifact(String(text).replace(/\r\n/g, "\n").split("\n"));
    const ops = [];
    let current = null;
    let hunk = null;

    const finishFile = () => {
      if (hunk && current) current.hunks.push(hunk);
      hunk = null;
      if (current) {
        if (current.type === "add" && !current.unifiedAddLines.length) {
          // add from /dev/null only carries hunks, lines come from them
        }
        ops.push(current);
        current = null;
      }
    };

    const parseName = (raw) => {
      let s = String(raw).trim();
      if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
      const tab = s.indexOf("\t");
      if (tab >= 0) s = s.slice(0, tab).trim();
      if (s === "/dev/null") return null;
      return s;
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.startsWith("diff --git ")) {
        finishFile();
        i += 1;
        continue;
      }
      if (line.startsWith("--- ")) {
        finishFile();
        const rawOld = parseName(line.slice(4));
        i += 1;
        if (i >= lines.length || !lines[i].startsWith("+++ ")) {
          throw new Error("Invalid unified diff: missing '+++' line after '---'");
        }
        const rawNew = parseName(lines[i].slice(4));
        i += 1;
        const isNew = rawOld === null;
        const isDelete = rawNew === null;
        let path = null;
        if (isNew) {
          path = rawNew && rawNew.startsWith("b/") ? rawNew.slice(2) : rawNew;
        } else if (isDelete) {
          path = rawOld && rawOld.startsWith("a/") ? rawOld.slice(2) : rawOld;
        } else {
          path = rawOld;
          if (
            rawOld.startsWith("a/") && rawNew.startsWith("b/") &&
            rawOld.slice(2) === rawNew.slice(2)
          ) {
            path = rawOld.slice(2);
          }
        }
        if (!path) throw new Error("Invalid unified diff: missing file path");
        current = {
          type: isNew ? "add" : isDelete ? "delete" : "update",
          path,
          moveTo: null,
          hunks: [],
          unified: true,
          unifiedAddLines: [],
        };
        continue;
      }
      if (
        line.startsWith("index ") || line.startsWith("new file mode") ||
        line.startsWith("deleted file mode") || line.startsWith("old mode") ||
        line.startsWith("new mode") || line.startsWith("similarity index") ||
        line.startsWith("dissimilarity index") || line.startsWith("rename from ") ||
        line.startsWith("rename to ")
      ) {
        i += 1;
        continue;
      }
      if (line.startsWith("@@")) {
        if (!current) throw new Error("Invalid unified diff: hunk before file header");
        if (hunk) current.hunks.push(hunk);
        const match = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
        if (!match) throw new Error(`Invalid unified diff hunk header: ${line}`);
        hunk = {
          oldLines: [],
          newLines: [],
          anchor: Math.max(0, Number(match[1]) - 1),
        };
        i += 1;
        continue;
      }
      if (!hunk) {
        i += 1;
        continue;
      }
      if (line.startsWith("\\ No newline at end of file")) {
        i += 1;
        continue;
      }
      if (line.startsWith("+")) hunk.newLines.push(line.slice(1));
      else if (line.startsWith("-")) hunk.oldLines.push(line.slice(1));
      else if (line.startsWith(" ")) {
        hunk.oldLines.push(line.slice(1));
        hunk.newLines.push(line.slice(1));
      } else if (line === "") {
        hunk.oldLines.push("");
        hunk.newLines.push("");
      } else {
        throw new Error(`Invalid unified diff line: ${line}`);
      }
      i += 1;
    }
    finishFile();
    return ops;
  }

  function parsePatch(text) {
    const trimmed = String(text).trimStart();
    if (trimmed.startsWith("*** Begin Patch")) return { format: "apply_patch", ops: parseCodexPatch(text) };
    if (trimmed.startsWith("--- ") || trimmed.startsWith("diff --git ")) {
      return { format: "unified", ops: parseUnifiedPatch(text) };
    }
    throw new Error("Unrecognized patch format: expected Codex apply_patch ('*** Begin Patch') or unified diff ('--- a/...')");
  }

  function blockMatchesAt(lines, block, index) {
    if (index < 0 || index + block.length > lines.length) return false;
    for (let k = 0; k < block.length; k += 1) {
      if (lines[index + k] !== block[k]) return false;
    }
    return true;
  }

  // Applies hunks to an array of lines. For Codex patches (sequential=true)
  // the search starts at the cursor and only moves forward; unified diff
  // hunks carry an anchor line number and also search backwards as a fallback.
  function applyHunks(lines, hunks, startIndex, sequential) {
    let cursor = Math.max(0, startIndex || 0);
    let result = lines.slice();
    let delta = 0;
    for (const hunk of hunks) {
      const oldLines = hunk.oldLines;
      const oldLen = oldLines.length;
      let position = -1;

      if (oldLen === 0) {
        position = Math.min(cursor, result.length);
      } else if (!sequential && hunk.anchor != null) {
        // Unified-diff anchors are original line numbers; apply line-count
        // shifts from earlier hunks before searching, then fall back to a
        // nearby scan if the file drifted.
        const preferred = Math.max(0, Math.min(hunk.anchor + delta, result.length - oldLen));
        for (let p = preferred; p + oldLen <= result.length; p += 1) {
          if (blockMatchesAt(result, oldLines, p)) { position = p; break; }
        }
        if (position < 0) {
          for (let p = preferred - 1; p >= 0; p -= 1) {
            if (blockMatchesAt(result, oldLines, p)) { position = p; break; }
          }
        }
      } else {
        for (let p = Math.max(0, cursor); p + oldLen <= result.length; p += 1) {
          if (blockMatchesAt(result, oldLines, p)) { position = p; break; }
        }
      }

      if (position < 0) {
        const preview = oldLines.slice(0, 3).join(" / ").slice(0, 160);
        throw new Error(`Patch hunk did not match the file content near: ${JSON.stringify(preview)}`);
      }
      result = result.slice(0, position).concat(hunk.newLines, result.slice(position + oldLen));
      cursor = position + hunk.newLines.length;
      delta += hunk.newLines.length - oldLen;
    }
    return result;
  }

  // ------------------------------------------------------------------ //
  // exec-backed helpers
  // ------------------------------------------------------------------ //

  async function fileExists(exec, path) {
    const quoted = shellQuote(path);
    const res = await exec("term_exec", {
      command: `if [ -e ${quoted} ] || [ -L ${quoted} ]; then printf ${EXISTS_MARKER}; fi`,
      timeout: 10,
      session_id: TERM_SESSION,
    });
    return String(res && res.output ? res.output : "").includes(EXISTS_MARKER);
  }

  async function ensureParentDir(exec, path) {
    const dir = dirnameOf(path);
    if (!dir || dir === ".") return;
    const res = await exec("term_exec", {
      command: `mkdir -p -- ${shellQuote(dir)}`,
      timeout: 15,
      session_id: TERM_SESSION,
    });
    if (res && res.exit_code != null && res.exit_code !== 0) {
      throw new Error(`could not create directory ${dir}: ${String(res.output || "").slice(0, 300)}`);
    }
  }

  async function readText(exec, path) {
    const res = await exec("file_read", { path });
    return res && typeof res.content === "string" ? res.content : "";
  }

  async function readTextIfExists(exec, path) {
    try {
      return await readText(exec, path);
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      if (/not a file|No such file|no such file/i.test(message)) return null;
      throw error;
    }
  }

  // ------------------------------------------------------------------ //
  // tool handlers
  // ------------------------------------------------------------------ //

  async function handleReadFile(args, exec) {
    const path = readFilePath(args.projectPath, args.file_path);
    const mode = args.mode || "slice";
    if (mode !== "slice" && mode !== "lines") throw new Error(`Unsupported read mode: ${mode}`);
    const content = await readText(exec, path);
    const { lines } = splitFileContent(content);
    const total = lines.length;
    if (!total) return "(empty file)";

    const startLine = clampInt(args.start_line, 1, 1, total + 1);
    const maxLines = clampInt(args.max_lines, DEFAULT_READ_LINES, 1, 100000);
    let startIndex = startLine - 1;
    let count;
    if (mode === "lines") {
      if (args.end_line == null) {
        count = maxLines;
      } else {
        const endLine = clampInt(args.end_line, startLine, 1, total);
        if (endLine < startLine) throw new Error("end_line must be >= start_line");
        count = Math.min(endLine - startLine + 1, maxLines);
      }
    } else {
      count = maxLines;
    }
    if (startIndex >= total) return `(no lines: file has ${total} lines)`;
    const slice = lines.slice(startIndex, startIndex + count);
    let text = formatNumberedLines(slice, startLine);
    const lastShown = startLine + slice.length - 1;
    if (lastShown < total || startLine > 1) {
      text += `\n(showing lines ${startLine}-${lastShown} of ${total})`;
    }
    return text;
  }

  async function handleCreateNewFile(args, exec) {
    const path = projectFilePath(args.projectPath, args.pathInProject);
    const overwrite = args.overwrite === true;
    const text = args.text == null ? "" : String(args.text);
    const exists = await fileExists(exec, path);
    if (exists && !overwrite) throw new Error(`File already exists: ${args.pathInProject}`);
    await ensureParentDir(exec, path);
    await exec("file_write", { path, content: text });
    return `${exists ? "Overwrote" : "Created"} file: ${args.pathInProject}`;
  }

  async function handleListDirectoryTree(args, exec) {
    const root = args.projectPath ? String(args.projectPath) : ".";
    const directoryPath = args.directoryPath
      ? readFilePath(args.projectPath, args.directoryPath)
      : root;
    const maxDepth = clampInt(args.maxDepth, 3, 0, 20);
    const payload = { path: directoryPath, max_depth: maxDepth };
    if (args.timeout != null) payload.timeout = Math.max(1, Math.ceil(Number(args.timeout) / 1000));
    const res = await exec("dir_tree", payload);
    return String(res && res.tree != null ? res.tree : "").replace(/\n+$/, "");
  }

  function formatSearchResults(result, kind) {
    const truncated = Boolean(result && result.truncated);
    if (kind === "files") {
      const files = Array.isArray(result && result.files) ? result.files : [];
      if (!files.length) return "(no matching files)";
      let text = files.join("\n");
      if (truncated) text += `\n... (truncated at ${files.length} results)`;
      return text;
    }
    const matches = Array.isArray(result && result.matches) ? result.matches : [];
    if (!matches.length) return "(no matches)";
    let text = matches
      .map((m) => `${m.file}:${m.line}:${m.column}: ${m.text}`)
      .join("\n");
    if (truncated) text += `\n... (truncated at ${matches.length} matches)`;
    return text;
  }

  function searchPayload(args) {
    return {
      root: args.projectPath ? String(args.projectPath) : ".",
      paths: Array.isArray(args.paths) ? args.paths.map(String) : [],
      limit: clampInt(args.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT),
      timeout: args.timeout != null ? Math.max(1, Math.ceil(Number(args.timeout) / 1000)) : undefined,
    };
  }

  function withDefined(obj) {
    for (const key of Object.keys(obj)) if (obj[key] === undefined) delete obj[key];
    return obj;
  }

  async function handleSearchFile(args, exec) {
    const payload = withDefined({ ...searchPayload(args), pattern: args.q });
    const res = await exec("file_search", payload);
    return formatSearchResults(res, "files");
  }

  async function handleSearchText(args, exec, regex) {
    const payload = withDefined({ ...searchPayload(args), q: args.q, regex });
    const res = await exec("file_search_text", payload);
    return formatSearchResults(res, "matches");
  }

  async function handleExecuteTerminalCommand(args, exec) {
    const rawCommand = String(args.command == null ? "" : args.command);
    if (!rawCommand.trim()) throw new Error("command is required");
    // JetBrains defaults: executeInShell=false (start as a process),
    // reuseExistingTerminalWindow=true.
    const executeInShell = args.executeInShell === true;
    const reuseTerminal = args.reuseExistingTerminalWindow !== false;
    const timeoutMs = clampInt(args.timeout, DEFAULT_TERMINAL_TIMEOUT_MS, 1, MAX_TERMINAL_TIMEOUT_MS);
    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    if (args.maxLinesCount != null) {
      const value = Number(args.maxLinesCount);
      if (!Number.isInteger(value) || value <= 2) throw new Error("maxLinesCount must be greater than 2");
    }
    const maxLines = clampInt(args.maxLinesCount, DEFAULT_TERMINAL_MAX_LINES, 3, 1000000);
    const truncateMode = args.truncateMode || "START";

    let commandText;
    if (executeInShell) {
      commandText = rawCommand;
    } else {
      const argv = parseCommandLine(rawCommand);
      if (!argv.length) throw new Error("command is required");
      commandText = `python3 -c ${shellQuote(EXEC_HELPER_PY)} ${argv.map(shellQuote).join(" ")}`;
    }
    const wrapped = args.projectPath
      ? `cd ${shellQuote(args.projectPath)} || exit 1; ${commandText}`
      : commandText;
    const sessionId = reuseTerminal
      ? TERM_SESSION
      : `wmc-job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let res;
    try {
      res = await exec("term_exec", { command: wrapped, timeout: timeoutSec, session_id: sessionId });
    } finally {
      if (!reuseTerminal) {
        try {
          await exec("term_kill", { id: sessionId });
        } catch {
          /* best effort */
        }
      }
    }
    if (res && res.error) throw new Error(String(res.error));
    const output = truncateText(res && res.output != null ? res.output : "", maxLines, truncateMode);
    const result = {};
    if (res && res.timed_out) {
      result.is_timed_out = true;
    } else {
      result.command_exit_code = res && res.exit_code != null ? Number(res.exit_code) : 0;
    }
    result.command_output = output;
    return JSON.stringify(result);
  }

  async function handleApplyPatch(args, exec) {
    const raw = args.input != null ? args.input : args.patch;
    if (typeof raw !== "string" || !raw.trim()) throw new Error("apply_patch requires 'input' (or its alias 'patch')");
    const { ops } = parsePatch(raw);
    if (!ops.length) throw new Error("Patch contains no file operations");
    const projectPath = args.projectPath ? String(args.projectPath) : "";
    const summary = [];

    for (const op of ops) {
      if (op.type === "add") {
        const path = projectFilePath(projectPath, op.path);
        let content;
        if (op.unified) {
          const lines = [];
          for (const hunk of op.hunks) lines.push(...hunk.newLines);
          content = joinFileContent(lines, lines.length > 0);
        } else {
          content = op.lines.length ? op.lines.join("\n") + "\n" : "";
        }
        if (await fileExists(exec, path)) throw new Error(`File already exists: ${op.path}`);
        await ensureParentDir(exec, path);
        await exec("file_write", { path, content });
        summary.push(`A ${op.path}`);
      } else if (op.type === "delete") {
        const path = projectFilePath(projectPath, op.path);
        if (!(await fileExists(exec, path))) throw new Error(`File not found: ${op.path}`);
        const res = await exec("term_exec", { command: `rm -f -- ${shellQuote(path)}`, timeout: 15, session_id: TERM_SESSION });
        if (res && res.exit_code != null && res.exit_code !== 0) {
          throw new Error(`could not delete ${op.path}: ${String(res.output || "").slice(0, 300)}`);
        }
        summary.push(`D ${op.path}`);
      } else if (op.type === "update") {
        const path = projectFilePath(projectPath, op.path);
        const existing = await readTextIfExists(exec, path);
        if (existing == null) throw new Error(`File not found: ${op.path}`);
        const { lines, hasTrailingNewline } = splitFileContent(existing);
        const updated = applyHunks(lines, op.hunks, 0, !op.unified);
        const keepNewline = hasTrailingNewline || (lines.length === 0 && updated.length > 0);
        const content = joinFileContent(updated, keepNewline);
        if (op.moveTo) {
          const targetPath = projectFilePath(projectPath, op.moveTo);
          await ensureParentDir(exec, targetPath);
          await exec("file_write", { path: targetPath, content });
          await exec("term_exec", { command: `rm -f -- ${shellQuote(path)}`, timeout: 15, session_id: TERM_SESSION });
          summary.push(`M ${op.path} -> ${op.moveTo}`);
        } else {
          await exec("file_write", { path, content });
          summary.push(`M ${op.path}`);
        }
      }
    }
    return "Applied patch:\n" + summary.join("\n");
  }

  // ------------------------------------------------------------------ //
  // tool definitions
  // ------------------------------------------------------------------ //

  const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const MUTATING = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
  const EXEC = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

  function objectSchema(properties, required) {
    return { type: "object", properties, required: required || [] };
  }

  const TOOL_DEFS = [
    {
      name: "read_file",
      description:
        "Read a text file from the workspace container. Returns 1-indexed numbered lines. Use start_line/max_lines (mode 'slice', default) or start_line/end_line inclusive (mode 'lines').",
      inputSchema: objectSchema(
        {
          file_path: { type: "string", description: "Path to the file, relative to the project root or absolute." },
          projectPath: PROJECT_PATH_SCHEMA,
          mode: { type: "string", enum: ["slice", "lines"], description: "Read mode: 'slice' (default) reads start_line + max_lines; 'lines' reads start_line..end_line inclusive." },
          start_line: { type: "integer", description: "1-based line number to start reading from (default 1)." },
          end_line: { type: "integer", description: "1-based inclusive end line for mode 'lines'." },
          max_lines: { type: "integer", description: "Maximum number of lines to return (default 2000)." },
        },
        ["file_path"],
      ),
      annotations: READ_ONLY,
      handler: handleReadFile,
    },
    {
      name: "create_new_file",
      description:
        "Create a new file inside the project directory (parent directories are created automatically) and optionally write text into it. Fails if the file exists unless overwrite is true.",
      inputSchema: objectSchema(
        {
          pathInProject: { type: "string", description: "Path of the new file relative to the project root." },
          text: { type: "string", description: "Content to write into the file (optional)." },
          overwrite: { type: "boolean", description: "Overwrite an existing file (default false)." },
          projectPath: PROJECT_PATH_SCHEMA,
        },
        ["pathInProject"],
      ),
      annotations: MUTATING,
      handler: handleCreateNewFile,
    },
    {
      name: "list_directory_tree",
      description:
        "Return a tree representation of a directory in the workspace container (like the tree utility). Use it to explore the project structure before reading files.",
      inputSchema: objectSchema(
        {
          directoryPath: { type: "string", description: "Directory relative to the project root. Defaults to the project root." },
          maxDepth: { type: "integer", description: "Maximum recursion depth: 0 shows only the root, 1 shows direct children, etc. Default 3." },
          timeout: { type: "number", description: "Timeout in milliseconds." },
          projectPath: PROJECT_PATH_SCHEMA,
        },
        [],
      ),
      annotations: READ_ONLY,
      handler: handleListDirectoryTree,
    },
    {
      name: "search_file",
      description:
        "Search for files by glob pattern within the project (e.g. '**/*.py', 'src/**/Foo*.java'). Patterns without '/' match at any depth. Optional paths filters are globs relative to the project root, '!' prefixed entries exclude, a trailing '/' expands to '/**'.",
      inputSchema: objectSchema(
        {
          q: { type: "string", description: "Glob pattern to search for." },
          paths: { type: "array", items: { type: "string" }, description: "Optional path glob filters; '!' excludes; trailing '/' expands to '/**'." },
          limit: { type: "integer", description: "Maximum number of results (default 100)." },
          timeout: { type: "number", description: "Timeout in milliseconds." },
          projectPath: PROJECT_PATH_SCHEMA,
        },
        ["q"],
      ),
      annotations: READ_ONLY,
      handler: handleSearchFile,
    },
    {
      name: "search_text",
      description:
        "Search for a literal text substring within project files. Returns matches with file path, 1-based line and column, and the matching line.",
      inputSchema: objectSchema(
        {
          q: { type: "string", description: "Text substring to search for." },
          paths: { type: "array", items: { type: "string" }, description: "Optional path glob filters; '!' excludes; trailing '/' expands to '/**'." },
          limit: { type: "integer", description: "Maximum number of matches (default 100)." },
          timeout: { type: "number", description: "Timeout in milliseconds." },
          projectPath: PROJECT_PATH_SCHEMA,
        },
        ["q"],
      ),
      annotations: READ_ONLY,
      handler: (args, exec) => handleSearchText(args, exec, false),
    },
    {
      name: "search_regex",
      description:
        "Search for regex matches within project files. Returns matches with file path, 1-based line and column, and the matching line.",
      inputSchema: objectSchema(
        {
          q: { type: "string", description: "Regular expression to search for (Python re syntax)." },
          paths: { type: "array", items: { type: "string" }, description: "Optional path glob filters; '!' excludes; trailing '/' expands to '/**'." },
          limit: { type: "integer", description: "Maximum number of matches (default 100)." },
          timeout: { type: "number", description: "Timeout in milliseconds." },
          projectPath: PROJECT_PATH_SCHEMA,
        },
        ["q"],
      ),
      annotations: READ_ONLY,
      handler: (args, exec) => handleSearchText(args, exec, true),
    },
    {
      name: "apply_patch",
      description:
        "Apply a patch in the Codex apply_patch format ('*** Begin Patch' ... '*** End Patch', supporting Add/Delete/Update and Move to) or the unified Git diff format. Paths must stay inside the project directory.",
      inputSchema: objectSchema(
        {
          input: { type: "string", description: "Patch text in Codex apply_patch or unified Git diff format." },
          patch: { type: "string", description: "Alias of input." },
          projectPath: PROJECT_PATH_SCHEMA,
        },
        [],
      ),
      annotations: MUTATING,
      handler: handleApplyPatch,
    },
    {
      name: "execute_terminal_command",
      description:
        "Execute a command in the workspace web IDE's integrated terminal and return a JSON object with command_output and command_exit_code (or is_timed_out: true with partial command_output on timeout). Each call starts a fresh process from the project root: shell state (cd, export, aliases) does not persist across calls, and commands run in a dedicated bridge terminal, not the user's active terminal. When executeInShell is false (default) the command line is split into arguments and started directly as a process; when true it is executed by the user's shell (pipes, redirection, variables, builtins). Output is truncated to maxLinesCount lines (default 1000).",
      inputSchema: objectSchema(
        {
          command: { type: "string", description: "Command to execute." },
          executeInShell: {
            type: "boolean",
            description: "Whether to execute the command in the default user's shell (shell syntax: pipes, redirections, variables, builtins) so the user's real environment is preserved. When false (default) the command is parsed into arguments and started directly as a process.",
          },
          reuseExistingTerminalWindow: {
            type: "boolean",
            description: "Whether to reuse the bridge's existing terminal window (default true). When false a fresh terminal is created for this command and closed afterwards.",
          },
          timeout: { type: "number", description: "Timeout in milliseconds (default 60000)." },
          maxLinesCount: { type: "integer", description: "Maximum number of lines to return (default 1000; must be greater than 2)." },
          truncateMode: {
            type: "string",
            enum: ["START", "MIDDLE", "END", "NONE"],
            description: "How to truncate the text: START (default) keeps the first lines and appends the truncation marker, END keeps the last lines, MIDDLE keeps the first and last halves, NONE does not truncate at all.",
          },
          projectPath: PROJECT_PATH_SCHEMA,
        },
        ["command"],
      ),
      annotations: EXEC,
      handler: handleExecuteTerminalCommand,
    },
  ];

  // Public defs without handlers (what MCP tools/list returns).
  const PUBLIC_TOOLS = TOOL_DEFS.map(({ handler, ...def }) => def);
  const HANDLERS = new Map(TOOL_DEFS.map((tool) => [tool.name, tool.handler]));

  async function callTool(name, args, exec) {
    const handler = HANDLERS.get(name);
    if (!handler) throw new Error(`Unknown tool: ${name}`);
    return await handler(args || {}, exec);
  }

  root.WmcTools = {
    tools: PUBLIC_TOOLS,
    callTool,
    // exported for tests / reuse
    parsePatch,
    parseCodexPatch,
    parseUnifiedPatch,
    applyHunks,
    splitFileContent,
    joinFileContent,
    truncateText,
    parseCommandLine,
    TRUNCATED_MARKER,
    MAX_TEXT_LENGTH,
    EXEC_HELPER_PY,
    formatNumberedLines,
    projectFilePath,
    normalizeProjectPath,
    shellQuote,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
