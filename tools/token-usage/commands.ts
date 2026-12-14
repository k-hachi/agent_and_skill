// Split a shell command line into the harness programs it actually runs (repo scripts under tools/, aidlc CLI).
// A program counts only at command position; mentions inside arguments or quoted text are ignored.

export interface Invocation {
  kind: "repo-tool" | "aidlc-cli";
  name: string;
  args: string[];
}

interface Token {
  text: string;
  quoted: boolean;
}

const RUNNERS = new Set(["bun", "node", "python", "python3", "py", "deno", "tsx"]);
const RUNNER_SUBCOMMANDS = new Set(["run"]);
const AIDLC_TOP = new Set(["engine", "config", "doctor", "version", "help", "init", "upgrade", "update", "status"]);
const AIDLC_ENGINE = new Set([
  "status", "recompose", "now", "skill-text", "state", "audit", "graph", "runtime", "sensor", "swarm", "bolt", "worktree", "jump", "log",
  "learnings", "testing-posture", "validate", "intent", "space", "scope", "config", "plugin", "knowledge", "gen", "workspace",
  "review-brief", "orchestrate", "hook", "statusline", "adapter",
]);
const SCRIPT = /(?:^|[\\/])(tools[\\/][^\\/\s]+(?:[\\/][^\\/\s]+)*\.(?:ts|py))$/i;
const SEPARATORS = new Set([";", "\n", "\r", "|", "&", "{", "}", "(", ")"]);

interface Segment {
  tokens: Token[];
  // Started by PowerShell's call operator `&`, which may run a quoted program path.
  call: boolean;
}

// Tokenize per command segment. Separators are the unquoted characters in SEPARATORS (covers ;, &&, ||, pipes, blocks).
// Here-string (@'...'@, @"..."@) and heredoc (<<WORD ... WORD) bodies are text, never commands.
// A backslash is not an escape character: PowerShell paths such as "C:\dir\" end at the quote.
function segments(command: string): Segment[] {
  const result: Segment[] = [];
  let tokens: Token[] = [];
  let call = false;
  let text = "";
  let quoted = false;
  let started = false;
  const heredocs: string[] = [];
  const endToken = () => {
    if (started) tokens.push({ text, quoted });
    text = "";
    quoted = false;
    started = false;
  };
  const endSegment = (nextCall: boolean) => {
    endToken();
    if (tokens.length > 0) result.push({ tokens, call });
    tokens = [];
    call = nextCall;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const hereString = c === "@" && (command[i + 1] === "'" || command[i + 1] === '"') && /^[ \t]*\r?\n/.test(command.slice(i + 2));
    if (hereString) {
      const close = `\n${command[i + 1]}@`;
      const bodyStart = command.indexOf("\n", i) + 1;
      const end = command.indexOf(close, bodyStart - 1);
      started = true;
      quoted = true;
      text += command.slice(bodyStart, end < 0 ? command.length : end);
      i = end < 0 ? command.length : end + close.length - 1;
    } else if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      const m = /^<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1/.exec(command.slice(i));
      if (m) {
        heredocs.push(m[2]!);
        i += m[0].length - 1;
      } else {
        i++;
      }
    } else if (c === "\n" && heredocs.length > 0) {
      endSegment(false);
      let pos = i + 1;
      while (heredocs.length > 0 && pos < command.length) {
        const next = command.indexOf("\n", pos);
        const lineEnd = next < 0 ? command.length : next;
        if (command.slice(pos, lineEnd).trim() === heredocs[0]) heredocs.shift();
        pos = lineEnd + 1;
      }
      heredocs.length = 0;
      i = pos - 1;
    } else if (c === '"' || c === "'") {
      started = true;
      quoted = true;
      for (i++; i < command.length && command[i] !== c; i++) {
        if (c === '"' && command[i] === "`" && i + 1 < command.length) i++;
        text += command[i];
      }
    } else if (c === "&" && command[i + 1] !== "&" && command[i - 1] !== "&") {
      endSegment(true);
    } else if (SEPARATORS.has(c)) {
      endSegment(false);
    } else if (c === " " || c === "\t") {
      endToken();
    } else {
      started = true;
      text += c;
    }
  }
  endSegment(false);
  return result;
}

const programName = (token: string) => (token.split(/[\\/]/).at(-1) ?? token).toLowerCase().replace(/\.(exe|cmd)$/, "");
const scriptName = (token: string) => token.match(SCRIPT)?.[1]?.replaceAll("\\", "/") ?? null;

function invocation({ tokens, call: callOperator }: Segment): Invocation | null {
  let rest = tokens;
  // PowerShell / shell assignment prefix: `$x = cmd` or `$x=cmd`
  if (rest[0] && !rest[0].quoted && /^\$[\w:]+=?$/.test(rest[0].text)) rest = rest[0].text.endsWith("=") ? rest.slice(1) : rest[1]?.text === "=" ? rest.slice(2) : rest;
  const [head, ...tail] = rest;
  if (!head) return null;
  // A quoted program is accepted only after PowerShell's call operator `& "...\bun.exe" ...`.
  if (head.quoted && !callOperator) return null;
  const args = (from: Token[]) => from.map((t) => t.text);

  const direct = scriptName(head.text);
  if (direct) return { kind: "repo-tool", name: direct, args: args(tail) };

  const program = programName(head.text);
  if (RUNNERS.has(program)) {
    let i = 0;
    while (i < tail.length && !tail[i]!.quoted && (tail[i]!.text.startsWith("-") || RUNNER_SUBCOMMANDS.has(tail[i]!.text))) i++;
    const script = tail[i] ? scriptName(tail[i]!.text) : null;
    return script ? { kind: "repo-tool", name: script, args: args(tail.slice(i + 1)) } : null;
  }
  if (program === "aidlc") {
    const [first, second] = args(tail);
    const name =
      first === "engine"
        ? `aidlc engine ${second && AIDLC_ENGINE.has(second) ? second : "<other>"}`
        : `aidlc ${first && AIDLC_TOP.has(first) ? first : "<other>"}`;
    return { kind: "aidlc-cli", name, args: args(tail) };
  }
  return null;
}

export function parseInvocations(command: string): Invocation[] {
  return segments(command)
    .map(invocation)
    .filter((x): x is Invocation => x !== null);
}
