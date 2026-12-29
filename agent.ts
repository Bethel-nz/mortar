#!/usr/bin/env bun
import { createOpenAI } from "@ai-sdk/openai";
import { type ModelMessage, stepCountIs, streamText } from "ai";
import { Bash } from "just-bash";
import { createInterface } from "node:readline/promises";
import { MongoFs, mongoBashDefense } from "@vyr-e/mongo-vfs";
import { attachMentionMenu } from "./mention-menu.ts";
import { MONGO_URI } from "./mongo.ts";
import { commandTouchesProtectedPath, createPermissions, fsDeny, permissionsPrompt, toolName } from "./permissions.ts";
import { SandboxRunner } from "./sandbox.ts";
import { expandTags, suggestTags, tagsToPaths } from "./tags.ts";
import { createTools } from "./tools.ts";
import * as ui from "./ui.ts";

const DEFAULT_MODEL = "muse-ember-1.1";
// Several agents can share one workspace: run each with the same
// MORTAR_WORKSPACE and its own MORTAR_AGENT. MongoFs change streams keep every
// agent's view of the files current; each agent gets its own VM, so their
// runs and servers never collide.
const WORKSPACE = process.env.MORTAR_WORKSPACE ?? "mortar";
const AGENT = process.env.MORTAR_AGENT;
const MAX_STEPS = 40;

const apiKey = process.env.META_API_KEY;
if (!apiKey) {
  ui.failure("META_API_KEY is not set — put your Meta API key in mortar/.env");
  process.exit(1);
}

const spinner = new ui.Spinner();
const turn = {
  text: new ui.TextRenderer(),
  last: "none" as "none" | "text" | "tools",
  beginText() {
    if (this.last === "tools") process.stdout.write("\n");
    this.last = "text";
  },
  beginTools() {
    if (this.last === "tools") return;
    if (this.text.end()) process.stdout.write("\n");
    this.last = "tools";
  },
  end() {
    this.text.end();
    this.last = "none";
  },
};

let asking = false;
/** The running turn's abort; Ctrl-C fires it instead of killing the process. */
let activeTurn: AbortController | null = null;

async function onApproval({ action, input }: { action: string; input: unknown }): Promise<boolean> {
  if (process.env.AUTO_APPROVE) return true;
  asking = true;
  spinner.stop();
  turn.beginTools();
  // Ctrl-C during the prompt aborts the turn; the race resolves the question
  // as a decline rather than leaving it pending forever.
  let onAbort: () => void = () => {};
  const aborted = new Promise<string>((resolve) => {
    onAbort = () => resolve("");
    activeTurn?.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const answer = await Promise.race([
      rl.question(ui.approvalQuestion(toolName(action), input as Record<string, unknown>)),
      aborted,
    ]);
    const approved = answer.trim().toLowerCase() === "y";
    // The prompt stopped the spinner; an approved run or serve gets it back,
    // with the command's output beside it, for as long as it takes.
    if (approved) spinner.start(`running ${toolName(action)}`);
    return approved;
  } finally {
    activeTurn?.signal.removeEventListener("abort", onAbort);
    asking = false;
  }
}

const { gate, canRead, canWrite } = createPermissions(onApproval);

const fs = await MongoFs.open(MONGO_URI, { db: "vfs", workspace: WORKSPACE, deny: fsDeny });
const bash = new Bash({ fs, cwd: "/", defenseInDepth: mongoBashDefense });
const sandbox = new SandboxRunner({
  fs,
  name: AGENT ? `mortar-${WORKSPACE}-${AGENT}` : `mortar-${WORKSPACE}`,
  canPush: canRead,
  canPull: canWrite,
});
const tools = createTools({ fs, bash, sandbox, gate, onOutput: (chunk) => spinner.output(chunk) });
const tagSource = { fs, canRead, canWrite };

const model = createOpenAI({ baseURL: "https://api.meta.ai/v1", apiKey }).responses(
  process.argv[2] ?? process.env.MORTAR_MODEL ?? DEFAULT_MODEL,
);

const system = [
  `You are mortar, a coding agent working inside a MongoDB-backed virtual filesystem mounted at /.`,
  `Use tools only when the request needs them. Answer greetings, small talk, and general questions directly, without looking at the workspace.`,
  `The workspace may already hold files. Look at them only when the task is about them; don't explore up front.`,
  `Prefer search_replace over write_file for edits — it sends only the changed bytes.`,
  `bash is a simulated shell over the VFS: good for ls, cat, grep, but it cannot run programs. Use run to execute code, install packages, or run tests in a real Linux VM; its file changes land back in the workspace.`,
  `Inside run, the workspace root is the working directory, not /. Use relative paths there: python3 hello/main.py, not python3 /hello/main.py.`,
  `To show a running app (a web app, an API), start it with serve, not run: run waits for its command to exit, while serve keeps the server up and returns a public URL. Bind the server to 0.0.0.0. Give the user the URL. Stop it with stop_server when the user asks or the server is no longer needed.`,
  `rm and mv inside run only touch the VM copy: the next run restores whatever the workspace still holds. To delete or rename workspace files for real, call delete_file or move_file — they go straight to the workspace and ask the human for approval.`,
  `The user can tag files as @path. Tagged files arrive inline in <tagged-files> blocks, current as of that message, so don't re-read them unless they may have changed. Files the user attaches from their own machine land in /attachments/.`,
  ...(AGENT
    ? [`You are agent "${AGENT}". Other agents work in this same workspace at the same time and their edits appear live. Re-read a file right before editing it, and keep to the part of the task you were given.`]
    : []),
  "",
  permissionsPrompt,
].join("\n");

const messages: ModelMessage[] = [];
const rl = createInterface({ input: process.stdin, output: process.stdout });
attachMentionMenu(rl, (partial) => suggestTags(tagSource, partial), () => !asking);

let stdinClosed = false;
let busy = false;
rl.on("close", () => {
  stdinClosed = true;
  setImmediate(() => busy || void shutdown());
});
// Taking over SIGINT means readline's default (exit on empty line) is ours to
// reimplement: abort the running turn if there is one, otherwise behave like
// the default — clear a half-typed line, exit on an empty one.
rl.on("SIGINT", () => {
  if (activeTurn) {
    activeTurn.abort();
    return;
  }
  if ((rl as { line?: string }).line?.length) rl.write(null, { ctrl: true, name: "u" });
  else void shutdown();
});

ui.banner(WORKSPACE, AGENT);

for (;;) {
  let input: string;
  try {
    input = await rl.question(ui.PROMPT);
  } catch {
    break;
  }
  if (!input.trim()) continue;

  busy = true;
  if (input.trimStart().startsWith("!")) await shellCommand(input.trimStart().slice(1).trim());
  else await agentTurn(input);
  busy = false;
  if (stdinClosed) break;
}
await shutdown();

async function agentTurn(input: string): Promise<void> {
  const controller = new AbortController();
  activeTurn = controller;
  let printed = false;
  try {
    const { content, tags } = await expandTags(input, tagSource);
    ui.tagResults(tags);
    messages.push({ role: "user", content });
    process.stdout.write("\n");
    spinner.start("thinking");

    const result = streamText({
      model,
      system,
      messages,
      tools,
      stopWhen: stepCountIs(MAX_STEPS),
      abortSignal: controller.signal,
      // store: false sends earlier messages in full; Meta rejects the item_reference shortcuts used otherwise.
      providerOptions: { openai: { store: false, forceReasoning: true, reasoningEffort: "medium", systemMessageMode: "system" } },
      onError: () => {},
    });

    for await (const part of result.stream) {
      if (part.type === "text-delta") {
        spinner.stop();
        printed ||= part.text.trim() !== "";
        turn.beginText();
        turn.text.write(part.text);
      } else if (part.type === "tool-call") {
        turn.beginTools();
        if (!asking) spinner.start(`running ${part.toolName}`);
      } else if (part.type === "tool-result" || part.type === "tool-error") {
        spinner.stop();
        printed = true;
        turn.beginTools();
        const toolInput = part.input as Record<string, unknown>;
        if (part.type === "tool-result") ui.toolResult(part.toolName, toolInput, part.output);
        else ui.toolError(part.toolName, toolInput, part.error);
        spinner.start("thinking");
      } else if (part.type === "error") {
        spinner.stop();
        printed = true;
        turn.end();
        if (controller.signal.aborted) break; // reported as (cancelled) below
        ui.failure(firstLine(part.error));
      }
    }
    spinner.stop();
    turn.end();
    if (controller.signal.aborted) cancelled();
    else {
      messages.push(...(await result.responseMessages));
      if (!printed) ui.notice("(the model returned an empty response — send it again)");
    }
  } catch (error) {
    spinner.stop();
    turn.end();
    if (controller.signal.aborted) cancelled();
    else if (!printed) ui.failure(firstLine(error));
  } finally {
    activeTurn = null;
    process.stdout.write("\n");
  }
}

/** Keeps message alternation intact after a Ctrl-C: the user message stays, the model's reply is recorded as cut short. */
function cancelled(): void {
  messages.push({ role: "assistant", content: "(cancelled)" });
  ui.notice("(cancelled)");
}

async function shellCommand(typed: string): Promise<void> {
  if (!typed) return;
  const command = await tagsToPaths(typed, fs);
  if (commandTouchesProtectedPath(command)) {
    ui.failure("that command touches a protected path (/.vault, .env)");
    return;
  }
  try {
    const result = await bash.exec(command);
    ui.shellOutput(result);
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").slice(0, 20_000);
    messages.push({
      role: "user",
      content: `I ran \`${command}\` in the workspace shell (exit ${result.exitCode}):\n\`\`\`\n${output}\n\`\`\``,
    });
  } catch (error) {
    ui.failure(firstLine(error));
  }
}

async function shutdown(): Promise<never> {
  spinner.stop();
  await sandbox.close();
  await fs.close();
  process.exit(0);
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0];
}
