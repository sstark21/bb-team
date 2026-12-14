// Hook of a guest working copy (lib/guest.ts). Installed outside the copy, so a
// guest cannot edit it.
// Usage: node guard.cjs <workspace> <marker>
// Default deny: a tool that is not listed here is refused. Any failure of this
// script must block the tool (the hook command adds `|| exit 2`).
"use strict";
const fs = require("node:fs");
const path = require("node:path");


/** Real path of a file that may not exist yet: resolve its deepest existing parent. */
function real(p) {
  let cur = p;
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest);
    } catch {
      // A dangling symlink would be followed on write: refuse to guess.
      let link = false;
      try {
        link = fs.lstatSync(cur).isSymbolicLink();
      } catch {}
      if (link) throw new Error(`broken symlink: ${cur}`);
      const up = path.dirname(cur);
      if (up === cur) return p;
      rest.unshift(path.basename(cur));
      cur = up;
    }
  }
}

const within = (root, p) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function inside(workspace, p) {
  if (typeof p !== "string" || p.startsWith("~")) return null;
  const root = fs.realpathSync(workspace);
  const abs = real(path.resolve(root, p));
  return within(root, abs) ? path.relative(root, abs) : null;
}

// Files that change what runs or gets loaded on the next turn (hooks, MCP servers,
// git config, instruction files whose @imports are read without a tool call):
// every hidden file or folder, and the instruction files. Names are compared the
// way macOS compares them, by full case folding: `.mcp.j\u017Fon` is `.mcp.json`
// on disk, and a plain case-insensitive regex does not see that.
const fold = (s) => s.normalize("NFC").toUpperCase().toLowerCase();
const PROTECTED = /(^|\/)(\.[^/]*|claude\.md|claude\.local\.md|agents\.md)(\/|$)/;
// Glob and Grep patterns that leave their base folder.
const escapes = (s) => typeof s === "string" && (path.isAbsolute(s) || s.startsWith("~") || /(^|[/{,])\.\.($|[/},])/.test(s));

// No Bash, subagents, web or MCP: a shell reaches the local bb server (even from
// the sandbox), and through it any file and a thread with full access.
const FREE = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "TaskGet", "TaskList", "ToolSearch", "ExitPlanMode", "AskUserQuestion"]);
const BB_TOOLS = /^mcp__bb-bridge__(ask_owner|team_post|team_find)$/;

/** Why the tool call is refused, or null to let the normal permission flow decide. */
function verdict(workspace, tool, input) {
  const outside = "вне рабочей копии гостевого вызова читать и писать нельзя";
  if (FREE.has(tool) || BB_TOOLS.test(tool)) return null;
  if (tool === "Read" || tool === "NotebookRead") return inside(workspace, input.file_path ?? input.notebook_path) === null ? outside : null;
  if (tool === "Edit" || tool === "Write" || tool === "MultiEdit" || tool === "NotebookEdit") {
    const rel = inside(workspace, input.file_path ?? input.notebook_path);
    if (rel === null) return outside;
    return PROTECTED.test(fold(rel)) ? "скрытые и служебные файлы (.git, .claude, .mcp.json, CLAUDE.md) в гостевом вызове не меняются" : null;
  }
  if (tool === "Glob" || tool === "Grep") {
    if (input.path !== undefined && inside(workspace, input.path) === null) return outside;
    if (tool === "Glob" && escapes(input.pattern)) return outside;
    return escapes(input.glob) ? outside : null;
  }
  return `инструмент ${tool} в гостевом вызове отключён`;
}

function main() {
  const [workspace, marker] = process.argv.slice(2);
  const event = JSON.parse(fs.readFileSync(0, "utf8"));
  // The marker tells the plugin that this copy's settings were really loaded.
  fs.writeFileSync(marker, String(Date.now()));
  if (event.hook_event_name !== "PreToolUse") return;
  const reason = verdict(workspace, event.tool_name, event.tool_input ?? {});
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    process.stderr.write(`guest guard failed: ${e && e.message}\n`);
    process.exit(2);
  }
}

module.exports = { verdict };
