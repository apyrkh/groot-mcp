// Scans local Claude Code session transcripts and prints COUNTS of how agents work and whether they
// call groot. Local and read-only; prints no transcript content, prompts or file paths.
// Usage: bun bench/usage-scan.ts [--root <dir>] [--project <substring>]... [--since <ISO>]
//        [--until <ISO>] [--names] [--json]
// Not shipped.
import { createReadStream, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

// ---------- pure classifiers ----------

export interface Segment {
  sep: string; // separator before this segment: "" (first), "&&", "||", ";", "|", "&", "\n"
  words: string[];
  raw: string;
}

// Splits a shell command on unquoted separators and unquotes the words. Not a full parser.
export function splitCommand(cmd: string): Segment[] {
  const segs: Segment[] = [];
  let words: string[] = [];
  let cur = "";
  let has = false;
  let raw = "";
  let sep = "";
  let quote = "";
  const endWord = () => {
    if (has) words.push(cur);
    cur = "";
    has = false;
  };
  const endSeg = (next: string) => {
    endWord();
    if (words.length > 0) segs.push({ sep, words, raw: raw.trim() });
    words = [];
    raw = "";
    sep = next;
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i] as string;
    if (quote) {
      raw += ch;
      if (ch === quote) quote = "";
      else if (quote === '"' && ch === "\\" && cmd[i + 1] === '"') {
        cur += '"';
        raw += '"';
        i++;
      } else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      raw += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      cur += ch + cmd[i + 1];
      has = true;
      raw += ch + cmd[i + 1];
      i++;
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      endSeg(two);
      i++;
    } else if (ch === ";" || ch === "|" || ch === "\n" || (ch === "&" && cmd[i - 1] !== ">")) {
      endSeg(ch);
    } else if (ch === " " || ch === "\t") {
      endWord();
      raw += ch;
    } else {
      cur += ch;
      has = true;
      raw += ch;
    }
  }
  endSeg("");
  return segs;
}

// Drops leading `VAR=x` words and a few wrappers.
function head(words: string[]): string[] {
  let i = 0;
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i] as string)) i++;
  while (words[i] === "time" || words[i] === "command") i++;
  return words.slice(i);
}

// Every command of the shell table (a test compares the two), plus `map`, which only old logs have.
export const GROOT_COMMANDS = [
  "def",
  "impl",
  "at",
  "grep",
  "refs",
  "hover",
  "brief",
  "outline",
  "symbols",
  "check",
  "rename",
  "mv",
  "instructions",
  "map",
];

// `groot <command>` at the start of a segment (after `cd … &&`, `;`, `|`, env vars).
export function grootShellCommands(cmd: string): string[] {
  const out: string[] = [];
  for (const s of splitCommand(cmd)) {
    const w = head(s.words);
    if (w[0] === "groot" && GROOT_COMMANDS.includes(w[1] as string)) out.push(w[1] as string);
  }
  return out;
}

const FLAGS_WITH_ARG = new Set([
  "-g",
  "-t",
  "-T",
  "-A",
  "-B",
  "-C",
  "-m",
  "-j",
  "-f",
  "--glob",
  "--type",
  "--type-not",
  "--include",
  "--exclude",
  "--max-count",
  "--context",
  "--max-depth",
]);

// Patterns of `rg`/`grep`/`git grep` searches. Segments after a pipe are output filters: skipped.
export function shellSearchPatterns(cmd: string): string[] {
  const out: string[] = [];
  for (const s of splitCommand(cmd)) {
    if (s.sep === "|") continue;
    let w = head(s.words);
    if (w[0] === "git" && w[1] === "grep") w = w.slice(1);
    else if (w[0] !== "rg" && w[0] !== "grep") continue;
    if (w.includes("--files")) continue;
    let pat: string | undefined;
    for (let i = 1; i < w.length; i++) {
      const x = w[i] as string;
      if (x === "-e" || x === "--regexp") {
        pat = w[i + 1];
        break;
      }
      if (x === "--") {
        pat = w[i + 1];
        break;
      }
      if (FLAGS_WITH_ARG.has(x)) i++;
      else if (!x.startsWith("-")) {
        pat = x;
        break;
      }
    }
    if (pat !== undefined) out.push(pat);
  }
  return out;
}

// One identifier or several joined with `|`: camelCase, snake_case or Capitalized, 4+ characters.
export function isSymbolPattern(pat: string): boolean {
  const alts = pat.split(/\\?\|/).filter((a) => a !== "");
  if (alts.length === 0) return false;
  return alts.every((a) => {
    const id = a
      .replace(/\\[bB<>]/g, "")
      .replace(/^\^|\$$/g, "")
      .replace(/\\?[()]/g, "");
    return /^[A-Za-z_][A-Za-z0-9_]{3,}$/.test(id) && (/[a-z][A-Z]|_/.test(id) || /^[A-Z]/.test(id));
  });
}

export const CODE_EXT = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "vue",
  "py",
  "java",
  "go",
  "rs",
  "kt",
  "cs",
  "sql",
]);
const TSJS_EXT = new Set(["ts", "tsx", "js", "jsx", "mjs", "vue"]);

const extOf = (p: string): string => {
  const m = /\.([A-Za-z0-9]+)$/.exec(p);
  return m ? (m[1] as string).toLowerCase() : "";
};

export const isCodeFile = (p: string): boolean => CODE_EXT.has(extOf(p));
export const isTsJsFile = (p: string): boolean => TSJS_EXT.has(extOf(p));

// A shell command shows a code file with cat / sed -n / head / nl. `whole` is cat or nl.
export function shellCodeRead(cmd: string): { whole: boolean } | null {
  let found: { whole: boolean } | null = null;
  for (const s of splitCommand(cmd)) {
    if (s.sep === "|") continue;
    const w = head(s.words);
    const name = w[0];
    if (name !== "cat" && name !== "nl" && name !== "head" && !(name === "sed" && w.includes("-n")))
      continue;
    if (w.some((x) => /^(\d?>>?|<<)/.test(x))) continue;
    const args = w.slice(1).filter((x) => !x.startsWith("-") && !/^\d+$/.test(x));
    const files = name === "sed" ? args.slice(1) : args;
    if (files.some(isCodeFile)) {
      found = { whole: name === "cat" || name === "nl" };
      break;
    }
  }
  return found;
}

const SWAP = /^s(.)(?:\\[b<])?([A-Za-z_]\w{2,})(?:\\[b>])?\1([A-Za-z_]\w{2,})\1[gI]*$/;

// `sed -i` / `perl -pi` that swaps one identifier for another. `multi`: several files.
export function shellRename(cmd: string): { multi: boolean } | null {
  for (const s of splitCommand(cmd)) {
    let w = head(s.words);
    if (w[0] === "xargs") w = w.slice(1);
    const inPlace =
      (w[0] === "sed" && w.some((x) => /^-[A-Za-z]*i/.test(x))) ||
      (w[0] === "perl" && w.some((x) => /^-[A-Za-z]*i/.test(x)));
    if (!inPlace) continue;
    const expr = w.find((x) => {
      const m = SWAP.exec(x);
      return m !== null && m[2] !== m[3];
    });
    if (!expr) continue;
    const files = w.filter((x) => x !== expr && /\.\w{1,5}$/.test(x) && !x.startsWith("-"));
    const multi =
      files.length >= 2 || /xargs|\$\(|\bfind\b|-exec|\*|\bfor\b|\brg -l|grep -rl/.test(cmd);
    return { multi };
  }
  return null;
}

export type CheckKind = "typecheck" | "test" | "lint" | "build" | "verify";

export function checkKinds(cmd: string): CheckKind[] {
  const out: CheckKind[] = [];
  for (const s of splitCommand(cmd)) {
    if (s.sep === "|") continue;
    let w = head(s.words);
    if (w[0] === "npx" || w[0] === "bunx") w = w.slice(1);
    const [a, b, c] = w;
    let k: CheckKind | null = null;
    if (a === "tsc" || a === "tsgo" || a === "pyright" || a === "mypy") k = "typecheck";
    else if (["pytest", "vitest", "jest"].includes(a as string)) k = "test";
    else if (["eslint", "biome", "ruff"].includes(a as string)) k = "lint";
    else if (["bun", "npm", "pnpm", "yarn"].includes(a as string)) {
      const t = b === "run" || b === "exec" ? c : b;
      if (t === "check" || t === "typecheck") k = "typecheck";
      else if (t === "test") k = "test";
      else if (t === "lint") k = "lint";
      else if (t === "build") k = "build";
      else if (t === "verify") k = "verify";
    } else if ((a === "go" && (b === "test" || b === "vet")) || (a === "cargo" && b === "test"))
      k = "test";
    else if (a === "cargo" && (b === "check" || b === "build"))
      k = b === "check" ? "typecheck" : "build";
    else if (a === "go" && b === "build") k = "build";
    else if (["gradle", "gradlew", "./gradlew", "mvn"].includes(a as string)) k = "build";
    if (k) out.push(k);
  }
  return out;
}

// A shell command that names a TS/JS file (not a bare glob such as `*.ts`).
export const shellTouchesTsJs = (cmd: string): boolean =>
  /[\w\])@-]\.(?:tsx?|jsx?|mjs|vue)\b/.test(cmd);

export const GROOT_MCP = /^mcp__groot(?:-dev)?__(.+)$/;

// The key of one MCP call: the tool name, and for the one `groot` tool also its command
// (`groot refs`), so the 0.7 server is counted per command like the shell.
export function grootMcpKey(tool: string, input: { command?: unknown }): string {
  if (tool !== "groot" || typeof input.command !== "string") return tool;
  const w = input.command.trim().split(/\s+/);
  const c = w[0] === "groot" ? w[1] : w[0];
  return GROOT_COMMANDS.includes(c as string) ? `groot ${c}` : "groot";
}

export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let t = "";
  for (const x of content) {
    if (x && typeof x === "object" && typeof (x as { text?: unknown }).text === "string")
      t += (x as { text: string }).text;
  }
  return t;
}

// ---------- stats ----------

export interface Counter {
  main: number;
  sub: number;
  err: number;
}
export interface ReadStat {
  calls: number;
  chars: number;
  whole: number;
}
export interface CheckStat {
  runs: number;
  failed: number;
  typeErrors: number;
}
export interface Stats {
  sessions: number;
  toolCalls: number;
  subagentCalls: number;
  tsJsSessions: number;
  grootShell: Record<string, Counter>;
  grootShellSessions: number;
  grootMcp: Record<string, number>;
  grootMcpSessions: number;
  grootAnySessions: number;
  searches: { shell: number; shellSymbol: number; grepTool: number; grepToolSymbol: number };
  reads: { shell: ReadStat; readTool: ReadStat; grootShell: ReadStat };
  renames: { total: number; multi: number };
  checks: Record<string, CheckStat>;
}

const readStat = (): ReadStat => ({ calls: 0, chars: 0, whole: 0 });
export const newStats = (): Stats => ({
  sessions: 0,
  toolCalls: 0,
  subagentCalls: 0,
  tsJsSessions: 0,
  grootShell: {},
  grootShellSessions: 0,
  grootMcp: {},
  grootMcpSessions: 0,
  grootAnySessions: 0,
  searches: { shell: 0, shellSymbol: 0, grepTool: 0, grepToolSymbol: 0 },
  reads: { shell: readStat(), readTool: readStat(), grootShell: readStat() },
  renames: { total: 0, multi: 0 },
  checks: {},
});

const shellCounter = (m: Record<string, Counter>, k: string): Counter => {
  const c = m[k] ?? { main: 0, sub: 0, err: 0 };
  m[k] = c;
  return c;
};

const add = (a: ReadStat, b: ReadStat) => {
  a.calls += b.calls;
  a.chars += b.chars;
  a.whole += b.whole;
};

export function mergeStats(into: Stats, s: Stats): void {
  into.sessions += s.sessions;
  into.toolCalls += s.toolCalls;
  into.subagentCalls += s.subagentCalls;
  into.tsJsSessions += s.tsJsSessions;
  into.grootShellSessions += s.grootShellSessions;
  into.grootMcpSessions += s.grootMcpSessions;
  into.grootAnySessions += s.grootAnySessions;
  for (const [k, v] of Object.entries(s.grootShell)) {
    const c = shellCounter(into.grootShell, k);
    c.main += v.main;
    c.sub += v.sub;
    c.err += v.err;
  }
  for (const [k, v] of Object.entries(s.grootMcp)) into.grootMcp[k] = (into.grootMcp[k] ?? 0) + v;
  for (const k of Object.keys(into.searches) as (keyof Stats["searches"])[])
    into.searches[k] += s.searches[k];
  add(into.reads.shell, s.reads.shell);
  add(into.reads.readTool, s.reads.readTool);
  add(into.reads.grootShell, s.reads.grootShell);
  into.renames.total += s.renames.total;
  into.renames.multi += s.renames.multi;
  for (const [k, v] of Object.entries(s.checks)) {
    const c = bump(into.checks, k);
    c.runs += v.runs;
    c.failed += v.failed;
    c.typeErrors += v.typeErrors;
  }
}

// ---------- transcript lines ----------

interface SessionFlags {
  active: boolean;
  tsJs: boolean;
  grootShell: boolean;
  grootMcp: boolean;
}
interface Pending {
  grootCmds: string[];
  read?: "shell" | "readTool" | "grootShell";
  whole: boolean;
  checks: CheckKind[];
}
export interface ScanState {
  stats: Stats;
  sessions: Map<string, SessionFlags>;
  pending: Map<string, Pending>;
  seen: Set<string>;
  since: number;
  until: number;
}
export const newScanState = (since = -Infinity, until = Infinity): ScanState => ({
  stats: newStats(),
  sessions: new Map(),
  pending: new Map(),
  seen: new Set(),
  since,
  until,
});

const bump = (m: Record<string, CheckStat>, k: string): CheckStat => {
  const c = m[k] ?? { runs: 0, failed: 0, typeErrors: 0 };
  m[k] = c;
  return c;
};

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export function processLine(line: string, sessionId: string, st: ScanState): void {
  const isAssistant = line.includes('"type":"assistant"');
  const isUser = !isAssistant && line.includes('"type":"user"') && line.includes('"tool_result"');
  if (!isAssistant && !isUser) return;
  let e: {
    timestamp?: string;
    isSidechain?: boolean;
    message?: { content?: unknown };
  };
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  const content = e.message?.content;
  if (!Array.isArray(content)) return;
  const blocks = content as Block[];
  const stats = st.stats;
  if (isUser) {
    for (const b of blocks) {
      if (b.type !== "tool_result" || !b.tool_use_id) continue;
      const p = st.pending.get(b.tool_use_id);
      if (!p) continue;
      st.pending.delete(b.tool_use_id);
      const text = resultText(b.content);
      const err = b.is_error === true;
      if (p.read) {
        const r = stats.reads[p.read];
        r.chars += text.length;
      }
      if (err) {
        for (const c of p.grootCmds) {
          const g = stats.grootShell[c];
          if (g) g.err++;
        }
      }
      if (p.checks.length > 0) {
        const typeErr = /error TS\d+/.test(text);
        for (const k of p.checks) {
          const c = bump(stats.checks, k);
          if (err) c.failed++;
          if (typeErr) c.typeErrors++;
        }
      }
    }
    return;
  }
  const ts = e.timestamp ? Date.parse(e.timestamp) : Number.NaN;
  if (st.since > -Infinity || st.until < Infinity) {
    if (Number.isNaN(ts) || ts < st.since || ts > st.until) return;
  }
  const flags = st.sessions.get(sessionId) ?? {
    active: false,
    tsJs: false,
    grootShell: false,
    grootMcp: false,
  };
  st.sessions.set(sessionId, flags);
  flags.active = true;
  const sub = e.isSidechain === true;
  for (const b of blocks) {
    if (b.type !== "tool_use" || !b.id || !b.name) continue;
    if (st.seen.has(b.id)) continue;
    st.seen.add(b.id);
    stats.toolCalls++;
    if (sub) stats.subagentCalls++;
    const input = b.input ?? {};
    const mcp = GROOT_MCP.exec(b.name);
    if (mcp) {
      const n = grootMcpKey(mcp[1] as string, input);
      stats.grootMcp[n] = (stats.grootMcp[n] ?? 0) + 1;
      flags.grootMcp = true;
      continue;
    }
    const filePath = typeof input.file_path === "string" ? input.file_path : "";
    if (b.name === "Read") {
      if (isTsJsFile(filePath)) flags.tsJs = true;
      if (isCodeFile(filePath)) {
        stats.reads.readTool.calls++;
        if (!input.offset && !input.limit) stats.reads.readTool.whole++;
        st.pending.set(b.id, { grootCmds: [], read: "readTool", whole: false, checks: [] });
      }
    } else if (["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(b.name)) {
      if (isTsJsFile(filePath)) flags.tsJs = true;
    } else if (b.name === "Grep") {
      stats.searches.grepTool++;
      if (typeof input.pattern === "string" && isSymbolPattern(input.pattern))
        stats.searches.grepToolSymbol++;
    } else if (b.name === "Bash" && typeof input.command === "string") {
      const cmd = input.command;
      if (shellTouchesTsJs(cmd)) flags.tsJs = true;
      const p: Pending = { grootCmds: [], whole: false, checks: [] };
      const g = grootShellCommands(cmd);
      if (g.length > 0) {
        flags.grootShell = true;
        for (const c of g) {
          const x = shellCounter(stats.grootShell, c);
          if (sub) x.sub++;
          else x.main++;
        }
        p.grootCmds = g;
        if (g.includes("def") || g.includes("outline")) {
          p.read = "grootShell";
          stats.reads.grootShell.calls++;
        }
      }
      for (const pat of shellSearchPatterns(cmd)) {
        stats.searches.shell++;
        if (isSymbolPattern(pat)) stats.searches.shellSymbol++;
      }
      const rd = shellCodeRead(cmd);
      if (rd && !p.read) {
        p.read = "shell";
        stats.reads.shell.calls++;
        if (rd.whole) stats.reads.shell.whole++;
      }
      const ren = shellRename(cmd);
      if (ren) {
        stats.renames.total++;
        if (ren.multi) stats.renames.multi++;
      }
      p.checks = checkKinds(cmd);
      for (const k of p.checks) bump(stats.checks, k).runs++;
      if (p.grootCmds.length > 0 || p.read || p.checks.length > 0) st.pending.set(b.id, p);
    }
  }
}

// Sums the per-session flags into the stats once a project is done.
export function finishProject(st: ScanState): Stats {
  for (const f of st.sessions.values()) {
    if (!f.active) continue;
    st.stats.sessions++;
    if (f.tsJs) st.stats.tsJsSessions++;
    if (f.grootShell) st.stats.grootShellSessions++;
    if (f.grootMcp) st.stats.grootMcpSessions++;
    if (f.grootShell || f.grootMcp) st.stats.grootAnySessions++;
  }
  return st.stats;
}

// ---------- files ----------

function jsonlFiles(dir: string, out: string[] = []): string[] {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, d.name);
    if (d.isDirectory()) jsonlFiles(p, out);
    else if (d.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

// The session is the top-level file name, or the folder that holds the subagent transcripts.
const sessionOf = (projectDir: string, file: string): string =>
  file
    .slice(projectDir.length + 1)
    .split("/")[0]
    ?.replace(/\.jsonl$/, "") ?? file;

export async function scanProject(
  projectDir: string,
  since: number,
  until: number,
): Promise<Stats> {
  const st = newScanState(since, until);
  for (const f of jsonlFiles(projectDir)) {
    if (since > -Infinity && statSync(f).mtimeMs < since) continue;
    const id = sessionOf(projectDir, f);
    const rl = createInterface({
      input: createReadStream(f, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) processLine(line, id, st);
  }
  return finishProject(st);
}

// ---------- report ----------

const tok = (chars: number) => Math.round(chars / 4);
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((100 * a) / b)}%` : "-");

export function formatStats(label: string, s: Stats): string {
  const L: string[] = [];
  L.push(`== ${label}`);
  L.push(
    `sessions ${s.sessions}, tool calls ${s.toolCalls}, in subagents ${pct(s.subagentCalls, s.toolCalls)}`,
  );
  L.push(`sessions that touched TS/JS code ${s.tsJsSessions}`);
  const cmds = Object.entries(s.grootShell).sort(
    (a, b) => b[1].main + b[1].sub - (a[1].main + a[1].sub),
  );
  const gsh = cmds.reduce((n, [, c]) => n + c.main + c.sub, 0);
  const gerr = cmds.reduce((n, [, c]) => n + c.err, 0);
  L.push(
    `groot shell calls ${gsh} (errors ${gerr}) in ${s.grootShellSessions} sessions` +
      (cmds.length
        ? `: ${cmds.map(([k, c]) => `${k} ${c.main}+${c.sub}sub/${c.err}err`).join(", ")}`
        : ""),
  );
  const mcp = Object.entries(s.grootMcp).sort((a, b) => b[1] - a[1]);
  L.push(
    `groot MCP calls ${mcp.reduce((n, [, v]) => n + v, 0)} in ${s.grootMcpSessions} sessions` +
      (mcp.length ? `: ${mcp.map(([k, v]) => `${k} ${v}`).join(", ")}` : ""),
  );
  L.push(`sessions with any groot call ${s.grootAnySessions}`);
  const se = s.searches;
  L.push(
    `searches: shell ${se.shell} (symbol-name only ${se.shellSymbol}, ${pct(se.shellSymbol, se.shell)}), Grep tool ${se.grepTool} (symbol-name only ${se.grepToolSymbol}, ${pct(se.grepToolSymbol, se.grepTool)})`,
  );
  const r = (n: string, x: ReadStat, whole = true) =>
    `${n} ${x.calls} calls, ${tok(x.chars)} tokens${whole ? `, ${x.whole} whole files` : ""}`;
  L.push(
    `code reading: ${r("shell cat/sed/head/nl", s.reads.shell)}; ${r("Read tool", s.reads.readTool)}`,
  );
  L.push(`groot def/outline in shell: ${r("", s.reads.grootShell, false).trim()}`);
  L.push(
    `shell renames (sed -i/perl -pi, one identifier): ${s.renames.total}, over several files ${s.renames.multi}`,
  );
  const ch = Object.entries(s.checks);
  L.push(
    `checks: ${ch.length ? ch.map(([k, c]) => `${k} ${c.runs} (failed ${c.failed}, type errors ${c.typeErrors})`).join(", ") : "none"}`,
  );
  return L.join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      root: { type: "string" },
      project: { type: "string", multiple: true },
      since: { type: "string" },
      until: { type: "string" },
      names: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const root = values.root ?? join(homedir(), ".claude", "projects");
  const since = values.since ? Date.parse(values.since) : -Infinity;
  const until = values.until ? Date.parse(values.until) : Infinity;
  if (Number.isNaN(since) || Number.isNaN(until)) throw new Error("bad --since or --until date");
  const filters = values.project ?? [];
  const folders = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("-"))
    .map((d) => d.name)
    .filter((n) => filters.length === 0 || filters.some((f) => n.includes(f)));
  const rows: { name: string; stats: Stats }[] = [];
  for (const name of folders)
    rows.push({ name, stats: await scanProject(join(root, name), since, until) });
  const live = rows
    .filter((r) => r.stats.sessions > 0)
    .sort((a, b) => b.stats.sessions - a.stats.sessions);
  const total = newStats();
  for (const r of live) mergeStats(total, r.stats);
  const label = (i: number, r: { name: string; stats: Stats }) =>
    values.names ? r.name : `project-${i + 1}`;
  if (values.json) {
    console.log(
      JSON.stringify({
        total,
        projects: live.map((r, i) => ({ project: label(i, r), ...r.stats })),
      }),
    );
    return;
  }
  const out = live.map((r, i) =>
    formatStats(`${label(i, r)} (${r.stats.sessions} sessions)`, r.stats),
  );
  out.push(formatStats(`TOTAL (${live.length} projects)`, total));
  console.log(out.join("\n\n"));
}

if (import.meta.main) await main();
