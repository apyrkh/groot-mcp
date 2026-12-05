import { describe, expect, test } from "bun:test";
import {
  checkKinds,
  finishProject,
  GROOT_COMMANDS,
  grootMcpKey,
  grootShellCommands,
  isSymbolPattern,
  newScanState,
  processLine,
  shellCodeRead,
  shellRename,
  shellSearchPatterns,
  shellTouchesTsJs,
  splitCommand,
} from "../../bench/usage-scan";
import { COMMANDS } from "../../src/shell/shell";

describe("splitCommand", () => {
  test("splits on unquoted separators only", () => {
    const s = splitCommand(`cd a && rg 'x|y' src | head -5; ls`);
    expect(s.map((x) => x.sep)).toEqual(["", "&&", "|", ";"]);
    expect(s[1]?.words).toEqual(["rg", "x|y", "src"]);
  });
});

describe("grootShellCommands", () => {
  test("finds groot at the start and after separators", () => {
    expect(grootShellCommands("groot refs a.ts 3 foo")).toEqual(["refs"]);
    expect(
      grootShellCommands("cd app && groot def a.ts 3 foo; echo x | groot outline b.ts"),
    ).toEqual(["def", "outline"]);
    expect(grootShellCommands("FOO=1 groot map")).toEqual(["map"]);
    expect(grootShellCommands("groot brief foo && groot check a.ts; groot at a.ts:3")).toEqual([
      "brief",
      "check",
      "at",
    ]);
  });
  test("knows every command of the shell table", () => {
    for (const c of Object.keys(COMMANDS)) expect(GROOT_COMMANDS).toContain(c);
  });
  test("an MCP call of the groot tool is counted by its command", () => {
    expect(grootMcpKey("groot", { command: "groot refs foo" })).toBe("groot refs");
    expect(grootMcpKey("groot", { command: " hover foo a.ts:3" })).toBe("groot hover");
    expect(grootMcpKey("groot", { command: "groot --help" })).toBe("groot");
    expect(grootMcpKey("groot", {})).toBe("groot");
    expect(grootMcpKey("groot_status", {})).toBe("groot_status");
    expect(grootMcpKey("lsp_references", { command: "x" })).toBe("lsp_references");
  });
  test("ignores mentions and unknown commands", () => {
    expect(grootShellCommands(`echo "groot refs"`)).toEqual([]);
    expect(grootShellCommands("groot --help")).toEqual([]);
    expect(grootShellCommands("ls groot")).toEqual([]);
    expect(grootShellCommands("git commit -m 'groot refs fix'")).toEqual([]);
    expect(grootShellCommands("cat /x/groot/a.ts")).toEqual([]);
    expect(grootShellCommands("groot def X | head")).toEqual(["def"]);
  });
});

describe("shellSearchPatterns", () => {
  test("rg, grep and git grep with flags", () => {
    expect(shellSearchPatterns("rg -n -g '*.ts' fooBar src")).toEqual(["fooBar"]);
    expect(shellSearchPatterns("grep -rn 'a_b\\|CamelCase' .")).toEqual(["a_b\\|CamelCase"]);
    expect(shellSearchPatterns("git grep -e useThing")).toEqual(["useThing"]);
    expect(shellSearchPatterns("cd x && rg --files")).toEqual([]);
    expect(shellSearchPatterns("rg -e fooBar -e bazQux")).toEqual(["fooBar"]);
    expect(shellSearchPatterns('rg -n "fooBar" | grep bar')).toEqual(["fooBar"]);
  });
  test("skips output filters after a pipe", () => {
    expect(shellSearchPatterns("bun test | grep fail")).toEqual([]);
    expect(shellSearchPatterns("ls; rg foo_bar")).toEqual(["foo_bar"]);
  });
});

describe("isSymbolPattern", () => {
  test("identifiers", () => {
    expect(isSymbolPattern("fooBar")).toBe(true);
    expect(isSymbolPattern("snake_case")).toBe(true);
    expect(isSymbolPattern("Capitalized")).toBe(true);
    expect(isSymbolPattern("\\bfooBar\\b")).toBe(true);
    expect(isSymbolPattern("fooBar|BazQux")).toBe(true);
    expect(isSymbolPattern("fooBar\\|baz_qux")).toBe(true);
  });
  test("not identifiers", () => {
    expect(isSymbolPattern("todo")).toBe(false);
    expect(isSymbolPattern("fooBar.*baz")).toBe(false);
    expect(isSymbolPattern("fooBar baz")).toBe(false);
    expect(isSymbolPattern("aB")).toBe(false);
    expect(isSymbolPattern("")).toBe(false);
  });
});

describe("shellCodeRead", () => {
  test("whole and partial reads of code files", () => {
    expect(shellCodeRead("cat src/a.ts")).toEqual({ whole: true });
    expect(shellCodeRead("nl src/a.ts | head")).toEqual({ whole: true });
    expect(shellCodeRead("sed -n '1,40p' src/a.tsx")).toEqual({ whole: false });
    expect(shellCodeRead("head -n 20 a.py")).toEqual({ whole: false });
    expect(shellCodeRead("cat a.ts b.ts")).toEqual({ whole: true });
  });
  test("not code reads", () => {
    expect(shellCodeRead("cat README.md")).toBeNull();
    expect(shellCodeRead("rg x | head -5 a.ts")).toBeNull();
    expect(shellCodeRead("cat > a.ts <<'EOF'")).toBeNull();
    expect(shellCodeRead("sed -i 's/a/b/' a.ts")).toBeNull();
  });
});

describe("shellRename", () => {
  test("identifier swaps", () => {
    expect(shellRename("sed -i '' 's/oldName/newName/g' src/a.ts")).toEqual({ multi: false });
    expect(shellRename("sed -i 's/\\boldName\\b/newName/g' a.ts b.ts")).toEqual({ multi: true });
    expect(shellRename("rg -l oldName | xargs sed -i 's/oldName/newName/g'")).toEqual({
      multi: true,
    });
    expect(shellRename("perl -pi -e 's/oldName/newName/g' src/*.ts")).toEqual({ multi: true });
  });
  test("not swaps", () => {
    expect(shellRename("sed -i 's/foo bar/baz/' a.ts")).toBeNull();
    expect(shellRename("sed 's/oldName/newName/g' a.ts")).toBeNull();
    expect(shellRename("sed -i 's/same/same/' a.ts")).toBeNull();
  });
});

describe("checkKinds", () => {
  test("kinds", () => {
    expect(checkKinds("cd x && bun run verify")).toEqual(["verify"]);
    expect(checkKinds("bun check")).toEqual(["typecheck"]);
    expect(checkKinds("npx tsc --noEmit | tail")).toEqual(["typecheck"]);
    expect(checkKinds("bun test test/a.test.ts")).toEqual(["test"]);
    expect(checkKinds("pnpm run lint && pnpm build")).toEqual(["lint", "build"]);
    expect(checkKinds(`git commit -m "run tests"`)).toEqual([]);
  });
});

describe("shellTouchesTsJs", () => {
  test("file names, not globs", () => {
    expect(shellTouchesTsJs("cat src/a.ts")).toBe(true);
    expect(shellTouchesTsJs("rg x --include=*.ts")).toBe(false);
    expect(shellTouchesTsJs("cat a.json")).toBe(false);
  });
});

const use = (id: string, name: string, input: object, extra = "") =>
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-05T10:00:00Z",
    ...(extra ? { isSidechain: true } : {}),
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
const result = (id: string, text: string, isError = false) =>
  JSON.stringify({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }],
    },
  });

describe("processLine", () => {
  test("counts a synthetic session", () => {
    const st = newScanState();
    const lines = [
      use("1", "Bash", { command: "groot refs a.ts 3 foo" }),
      result("1", "x".repeat(40), true),
      use("2", "Bash", { command: "groot def a.ts 3 foo" }, "sub"),
      result("2", "y".repeat(80)),
      use("3", "Bash", { command: "cat src/a.ts" }),
      result("3", "z".repeat(400)),
      use("4", "Read", { file_path: "src/b.ts", limit: 50 }),
      result("4", "w".repeat(40)),
      use("5", "Grep", { pattern: "fooBar" }),
      use("6", "mcp__groot__lsp_references", {}),
      use("7", "Bash", { command: "bun check" }),
      result("7", "src/a.ts: error TS2345: bad", true),
      use("7", "Bash", { command: "bun check" }),
    ];
    for (const l of lines) processLine(l, "s1", st);
    processLine("not json", "s1", st);
    const s = finishProject(st);
    expect(s.sessions).toBe(1);
    expect(s.toolCalls).toBe(7);
    expect(s.subagentCalls).toBe(1);
    expect(s.tsJsSessions).toBe(1);
    expect(s.grootShell.refs).toEqual({ main: 1, sub: 0, err: 1 });
    expect(s.grootShell.def).toEqual({ main: 0, sub: 1, err: 0 });
    expect(s.grootShellSessions).toBe(1);
    expect(s.grootMcp).toEqual({ lsp_references: 1 });
    expect(s.reads.shell).toEqual({ calls: 1, chars: 400, whole: 1 });
    expect(s.reads.readTool).toEqual({ calls: 1, chars: 40, whole: 0 });
    expect(s.reads.grootShell).toEqual({ calls: 1, chars: 80, whole: 0 });
    expect(s.searches.grepTool).toBe(1);
    expect(s.searches.grepToolSymbol).toBe(1);
    expect(s.checks.typecheck).toEqual({ runs: 1, failed: 1, typeErrors: 1 });
  });

  test("period filter drops lines outside it", () => {
    const st = newScanState(Date.parse("2026-12-06T00:00:00Z"));
    processLine(use("1", "Bash", { command: "groot refs a.ts 3 foo" }), "s1", st);
    expect(finishProject(st).sessions).toBe(0);
  });
});
