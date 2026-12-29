/**
 * Terminal rendering for mortar. Inline and scrollback-friendly: no full-screen
 * mode. Uses the 16 ANSI colors so the user's theme decides the palette, and
 * drops all escapes when NO_COLOR is set or stdout is not a terminal.
 */

import type { TagResult } from "./tags.ts";

const tty = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const sgr = (open: number, close: number) => (text: string) => (tty ? `\x1b[${open}m${text}\x1b[${close}m` : text);

export const c = {
  bold: sgr(1, 22),
  dim: sgr(2, 22),
  italic: sgr(3, 23),
  red: sgr(31, 39),
  green: sgr(32, 39),
  yellow: sgr(33, 39),
  magenta: sgr(35, 39),
  cyan: sgr(36, 39),
};

const out = (text: string) => process.stdout.write(text);

/**
 * Model and tool text must not drive the terminal. A stray \r or escape could
 * erase or hide part of an approval prompt, and bidi overrides can reorder it,
 * so control characters are shown as \xNN or \uNNNN instead. Newlines and tabs pass.
 */
export function printable(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

export const PROMPT = `${c.magenta("›")} `;

export function banner(workspace: string, agent?: string): void {
  out(`\n${c.bold(c.magenta("mortar"))}${c.dim(`  workspace ${workspace}${agent ? ` · agent ${agent}` : ""}`)}\n`);
  out(`${c.dim("ctrl-c to exit")}\n\n`);
}

// Frames redraw at most this often, which also caps how fast streamed output changes on screen.
const FRAME_MS = 100;
// Enough of the output's tail to hold its last line.
const TAIL_CHARS = 2_000;

/**
 * Braille spinner on its own line. Waits 200ms so fast steps never flash it.
 * While a command runs, the last line of its output shows beside the label.
 */
export class Spinner {
  private timer: ReturnType<typeof setInterval> | undefined;
  private delay: ReturnType<typeof setTimeout> | undefined;
  private shown = false;
  private running = false;
  private tail = "";

  start(label: string): void {
    this.stop();
    if (!tty) return;
    this.running = true;
    const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
    let i = 0;
    this.delay = setTimeout(() => {
      this.shown = true;
      this.timer = setInterval(() => out(spinnerLine(frames[i++ % frames.length], label, this.tail)), FRAME_MS);
    }, 200);
  }

  /** Output from the running command. Only kept; the next frame draws its last line. */
  output(chunk: string): void {
    if (this.running) this.tail = (this.tail + chunk).slice(-TAIL_CHARS);
  }

  stop(): void {
    clearTimeout(this.delay);
    clearInterval(this.timer);
    if (this.shown) out("\r\x1b[2K");
    this.shown = false;
    this.running = false;
    this.tail = "";
  }
}

/** One spinner frame, cut to the terminal width: a wrapped line would break the \r redraw. */
function spinnerLine(frame: string, label: string, tail: string): string {
  const head = `\r\x1b[2K  ${c.magenta(frame)} ${c.dim(label)}`;
  const room = (process.stdout.columns || 80) - label.length - 7;
  const line = lastLine(tail);
  if (!line || room < 10) return head;
  return `${head}${c.dim(`  ${line.length > room ? `${line.slice(0, room - 1)}…` : line}`)}`;
}

/**
 * The last non-blank line of command output, made safe to draw: color and
 * cursor escapes are dropped, a progress bar's \r rewrites count as new lines,
 * and any other control character is shown, not sent.
 */
export function lastLine(text: string): string {
  const plain = text.replace(/\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const lines = plain.split(/[\r\n]/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].replace(/\t/g, " ").trim();
    if (line) return printable(line);
  }
  return "";
}

/**
 * Streams model text a line at a time with light markdown: headings, bullets,
 * **bold**, `code`, and fenced blocks. Blank-line runs collapse to one, and
 * leading or trailing blanks around tool calls are dropped.
 */
export class TextRenderer {
  private line = "";
  private inFence = false;
  private wroteAny = false;
  private blank = false;

  write(delta: string): void {
    const parts = (this.line + printable(delta)).split("\n");
    this.line = parts.pop() ?? "";
    for (const part of parts) this.emit(part);
  }

  /** Flush the partial line. True when this block printed anything. */
  end(): boolean {
    if (this.line) this.emit(this.line);
    const wrote = this.wroteAny;
    this.line = "";
    this.inFence = false;
    this.wroteAny = false;
    this.blank = false;
    return wrote;
  }

  private emit(raw: string): void {
    if (!raw.trim() && !this.inFence) {
      this.blank = this.wroteAny;
      return;
    }
    if (this.blank) out("\n");
    this.blank = false;
    this.wroteAny = true;

    if (raw.trimStart().startsWith("```")) {
      this.inFence = !this.inFence;
      const lang = raw.trim().slice(3);
      out(`${c.dim(this.inFence ? `┌ ${lang}`.trimEnd() : "└")}\n`);
      return;
    }
    if (this.inFence) {
      out(`${c.dim("│")} ${c.cyan(raw)}\n`);
      return;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(raw);
    if (heading) {
      out(`${c.bold(inline(heading[1]))}\n`);
      return;
    }
    out(`${inline(raw.replace(/^(\s*)[-*]\s+/, `$1${c.dim("•")} `))}\n`);
  }
}

function inline(text: string): string {
  return text.replace(/`([^`]+)`/g, (_, code) => c.cyan(code)).replace(/\*\*([^*]+)\*\*/g, (_, b) => c.bold(b));
}

type ToolInput = Record<string, unknown>;

/** The one-line headline for a call: tool name plus its key argument. */
export function describeCall(tool: string, input: ToolInput): string {
  const arg = String(input.command ?? input.path ?? "");
  return `${c.bold(tool)}  ${oneLine(arg, 70)}${describeCwd(input)}`;
}

function describeCwd(input: ToolInput): string {
  const cwd = input.cwd && input.cwd !== "/" ? c.dim(` in ${printable(String(input.cwd))}`) : "";
  // serve publishes this port at a public URL, so the approval names it.
  const port = typeof input.port === "number" ? c.dim(` on port ${input.port}`) : "";
  return cwd + port;
}

export function toolResult(tool: string, input: ToolInput, output: unknown): void {
  const { meta, preview, ok } = summarize(tool, output);
  out(`  ${ok ? c.green("✓") : c.red("✗")} ${describeCall(tool, input)}${meta ? c.dim(`  · ${meta}`) : ""}\n`);
  for (const line of preview) out(`    ${c.dim("│")} ${ok ? c.dim(line) : c.red(line)}\n`);
}

export function toolError(tool: string, input: ToolInput, error: unknown): void {
  const message = printable(error instanceof Error ? error.message : String(error)).split("\n")[0];
  const denied = error instanceof Error && /Latch/.test(error.name);
  const mark = denied ? c.yellow("⊘") : c.red("✗");
  out(`  ${mark} ${describeCall(tool, input)}\n    ${c.dim("│")} ${denied ? c.yellow(message) : c.red(message)}\n`);
}

/**
 * Prints the call latch wants approved, then returns the y/N question. The
 * approval is the only wall in front of bash and run, so the human sees the
 * whole command, never a truncated one. The command goes out before the
 * question so readline only ever redraws the one-line prompt.
 */
export function approvalQuestion(tool: string, input: ToolInput): string {
  out(`  ${c.yellow("?")} ${c.bold(tool)}${describeCwd(input)}\n`);
  for (const line of printable(String(input.command ?? input.path ?? "")).split("\n")) {
    out(`    ${c.dim("│")} ${line}\n`);
  }
  return `    ${c.yellow("allow?")} ${c.dim("[y/N]")} `;
}

/** One line per @tag under the user's message: what was attached, refused, or not found. */
export function tagResults(tags: TagResult[]): void {
  for (const tag of tags) {
    if (tag.kind === "missing") {
      out(`  ${c.dim(`? @${tag.tag} is not in the workspace`)}\n`);
    } else if (tag.kind === "import-failed") {
      out(`  ${c.yellow("⊘")} ${c.bold(`@${tag.tag}`)}  ${c.yellow(tag.reason)}\n`);
    } else if (tag.kind === "denied") {
      out(`  ${c.yellow("⊘")} ${c.bold(tag.path)}  ${c.yellow("blocked by latch")}\n`);
    } else {
      const meta =
        tag.kind === "dir" ? `${tag.entries} entries`
        : tag.kind === "binary" ? `binary, ${tag.bytes} bytes`
        : `${tag.lines} lines${tag.truncated ? ", truncated" : ""}`;
      const from = "from" in tag && tag.from ? c.dim(`  ← ${tag.from}`) : "";
      out(`  ${c.magenta("@")} ${c.bold(tag.path)}${c.dim(`  · ${meta}`)}${from}\n`);
    }
  }
}

/** Raw output of a `!command`, printed as-is so files look exactly like they are stored. */
export function shellOutput({ stdout, stderr, exitCode }: { stdout: string; stderr: string; exitCode: number }): void {
  if (stdout) out(stdout.endsWith("\n") ? stdout : `${stdout}\n`);
  if (stderr) out(c.red(stderr.endsWith("\n") ? stderr : `${stderr}\n`));
  if (exitCode === 127) out(c.dim("this shell only simulates file commands; ask the agent to run programs\n"));
  else if (exitCode !== 0) out(c.dim(`exit ${exitCode}\n`));
  out("\n");
}

export function notice(text: string): void {
  out(`${c.dim(text)}\n`);
}

export function failure(text: string): void {
  out(`${c.red("✗")} ${text}\n`);
}

/** 840 → "0.8s", 75000 → "1m 15s". */
function duration(ms: number): string {
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Result metadata plus up to four preview lines (stdout tail, or stderr on failure). */
function summarize(tool: string, output: unknown): { meta: string; preview: string[]; ok: boolean } {
  if (typeof output === "string") {
    const n = output.split("\n").length;
    const unit = tool === "ls" ? "entr" + (n === 1 ? "y" : "ies") : "line" + (n === 1 ? "" : "s");
    return { meta: `${n} ${unit}`, preview: [], ok: true };
  }
  if (!output || typeof output !== "object") return { meta: "", preview: [], ok: true };

  const o = output as Record<string, unknown>;
  if (typeof o.exitCode === "number") {
    const ok = o.exitCode === 0;
    const stream = String((ok ? o.stdout : o.stderr || o.stdout) ?? "").trimEnd();
    const written = Array.isArray(o.written) && o.written.length ? ` · wrote ${o.written.join(" ")}` : "";
    const took = typeof o.durationMs === "number" ? ` · ${duration(o.durationMs)}` : "";
    return { meta: `exit ${o.exitCode}${took}${written}`, preview: tail(stream, 4), ok };
  }
  if (typeof o.bytes === "number") return { meta: `${o.bytes} bytes`, preview: [], ok: true };
  if (typeof o.rev === "number") return { meta: `rev ${o.rev}`, preview: [], ok: true };
  return { meta: "", preview: [], ok: true };
}

function tail(text: string, n: number): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  const shown = lines.slice(-n).map((line) => oneLine(line, 100));
  return lines.length > n ? [`… ${lines.length - n} more`, ...shown] : shown;
}

function oneLine(text: string, max: number): string {
  const flat = printable(text).replace(/\s*\n\s*/g, " ⏎ ");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
