/**
 * Real execution in a Vercel Sandbox VM that mirrors the MongoFs workspace.
 * Each run pushes the VFS into the VM, runs the command, and writes changed
 * files back. MongoFs stays the source of truth. Deletions in the VM are only
 * reported: deliberate removal is a gated workspace operation (delete_file,
 * move_file), and a shell in the VM must not get around that.
 */
import { type Command, Sandbox } from "@vercel/sandbox";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import type { MongoFs } from "@vyr-e/mongo-vfs";

// The VM's own cwd and $HOME is /vercel, full of dotfiles (.npmrc, .cache) that
// must not be mirrored or deleted, so the workspace gets a directory of its own.
export const ROOT = "/vercel/workspace";
const SKIP_DIRS = [
  "node_modules", ".git", ".venv", "venv", "__pycache__", ".cache", ".pytest_cache", "target",
  // Build output: never mirrored, so a build's artifacts stay in the VM.
  ".next", ".turbo", "dist", ".output", ".nuxt", ".svelte-kit", ".vercel", "coverage", ".parcel-cache",
];
const MAX_SYNC_BYTES = 1024 * 1024;
// Lockfiles change wholesale on every install and routinely pass 1 MiB, so
// they sync at a higher per-file cap than ordinary files.
const MAX_LOCKFILE_BYTES = 10 * 1024 * 1024;
const LOCKFILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml",
  "yarn.lock", "Cargo.lock", "poetry.lock", "uv.lock", "composer.lock", "Gemfile.lock",
  "go.sum", "flake.lock", "mix.lock",
]);
const MAX_OUTPUT_CHARS = 20_000;
// Reads and writes to Mongo and the VM API are round-trips; a formatter or
// codemod can touch dozens of files per run, so they go over the wire concurrently.
const IO_CONCURRENCY = 8;
// A server that crashes on startup should come back with its error, not a
// dead URL, so serve watches it this long before reporting it as up.
const SERVE_GRACE_MS = 5_000;
// Vercel Sandbox routes at most 15 ports per VM.
const MAX_PORTS = 15;

const syncLimitFor = (path: string): number =>
  LOCKFILES.has(posix.basename(path)) ? MAX_LOCKFILE_BYTES : MAX_SYNC_BYTES;

// `find` prints sandbox-relative paths of syncable files; sha1sum hashes them.
// The size cap here is the largest per-file limit; each path's own limit is
// applied where the path is known, in push() and pull().
const LIST_SCRIPT = [
  `find . \\( ${SKIP_DIRS.map((d) => `-name '${d}'`).join(" -o ")} \\) -prune`,
  `-o -type f -size -${MAX_LOCKFILE_BYTES}c -print0 | xargs -0 -r sha1sum`,
].join(" ");

/** Receives command output as it arrives, before the command finishes. */
export type OnOutput = (chunk: string, stream: "stdout" | "stderr") => void;

export interface SandboxRunnerOptions {
  fs: MongoFs;
  /** Stable sandbox name; the VM persists under it and resumes next session. */
  name: string;
  /** May this VFS path be copied into the VM? Protected paths must say no. */
  canPush: (path: string) => boolean;
  /** May the VM write this path back into the VFS? */
  canPull: (path: string) => boolean;
  /**
   * Write-back budget per run. Output dir names are a convention a build can
   * ignore (`--outDir`, a script, a renamed folder); the budget is not. A run
   * over either limit writes nothing back, and the next push clears its output
   * from the VM. Defaults: 100 files, 10 MiB.
   */
  maxPullFiles?: number;
  maxPullBytes?: number;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** VFS paths the command created or changed, now written to MongoFs. */
  written: string[];
  /** Changed in the VM but refused by canPull or the VFS, so not written. */
  refused: string[];
  /** Deleted in the VM; still in the VFS and restored on the next run. */
  deletedInSandbox: string[];
  /** Over the per-file sync limit (1 MiB; lockfiles 10 MiB), so not mirrored. */
  oversized: string[];
  /** Set when the run went over the write-back budget, so nothing was written. */
  discarded?: string;
}

export interface ServeResult {
  /** Public URL routed to the port, e.g. https://xxxx.vercel.run. */
  url: string;
  /** False when the server exited within the startup grace period. */
  running: boolean;
  /** Set when the server exited during startup, with its output. */
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  /** Over the per-file sync limit, so not mirrored into the VM. */
  oversized: string[];
}

export class SandboxRunner {
  private sandbox: Promise<Sandbox> | undefined;
  /**
   * sha1 per VFS path, keyed by the version it was computed at. A version is
   * rev, size and mtime: a file deleted and recreated starts again at rev 1,
   * so rev alone could match a different body.
   */
  private shas = new Map<string, { version: string; sha: string }>();
  /**
   * VFS path → sha1 of every syncable file in the VM, from the last run's
   * closing listing, so the next run can skip listing the VM before it pushes.
   * Set only when nothing else touched the VM during that run; cleared when a
   * run starts, fails, or a VM is created or resumed, and never kept while a
   * server serve started may be writing to the workspace.
   */
  private vmFiles: Map<string, string> | undefined;
  /** run and serve calls in flight, and how many have started, so a run can tell it had the VM to itself. */
  private inFlight = 0;
  private started = 0;
  /** Long-running servers started by serve, one per port. */
  private servers = new Map<number, Command>();
  /**
   * Route changes run one at a time. update() takes the full port list, so two
   * changes built from the same snapshot of routes could undo each other and
   * reopen a port that was just closed.
   */
  private routeChanges: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: SandboxRunnerOptions) {}

  async run(
    command: string,
    options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; onOutput?: OnOutput } = {},
  ): Promise<RunResult> {
    const sandbox = await this.connect();
    const known = this.takeVmFiles();
    const alone = this.inFlight++ === 0;
    const ticket = ++this.started;
    try {
      const before = known ?? (await this.list(sandbox));
      const { expected, oversized } = await this.push(sandbox, before);

      const stdout = capture("stdout", options.onOutput);
      const stderr = capture("stderr", options.onOutput);
      const result = await sandbox.runCommand({
        cmd: "bash",
        args: ["-lc", command],
        cwd: vmCwd(options.cwd),
        timeoutMs: options.timeoutMs ?? 5 * 60_000,
        signal: options.signal,
        stdout: stdout.stream,
        stderr: stderr.stream,
      });

      const { after, ...pulled } = await this.pull(sandbox, expected);
      // Another run or serve overlapping this one may have changed the VM after
      // the closing listing, so only a run that had the VM to itself keeps it.
      if (alone && ticket === this.started && !this.servers.size) this.vmFiles = after;
      return {
        exitCode: result.exitCode,
        stdout: clip(stdout.text()),
        stderr: clip(stderr.text()),
        ...pulled,
        oversized: [...new Set([...oversized, ...pulled.oversized])],
      };
    } finally {
      this.inFlight--;
    }
  }

  /**
   * Start a long-running server (a dev server, a preview) in the VM and route
   * a public URL to its port. The workspace is pushed first; nothing is pulled
   * back, since a server never finishes. A server already on that port is
   * stopped first, so calling serve again restarts it. Later runs push
   * workspace edits into the VM, so a server with hot reload picks them up.
   */
  async serve(
    command: string,
    options: { port: number; cwd?: string; signal?: AbortSignal; onOutput?: OnOutput },
  ): Promise<ServeResult> {
    const sandbox = await this.connect();
    const known = this.takeVmFiles();
    this.inFlight++;
    this.started++;
    try {
      return await this.startServer(sandbox, command, options, known);
    } finally {
      this.inFlight--;
    }
  }

  private async startServer(
    sandbox: Sandbox,
    command: string,
    options: { port: number; cwd?: string; signal?: AbortSignal; onOutput?: OnOutput },
    known: Map<string, string> | undefined,
  ): Promise<ServeResult> {
    const { oversized } = await this.push(sandbox, known ?? (await this.list(sandbox)));

    // A failed kill throws and leaves the old server tracked, so stop_server can still reach it.
    const previous = this.servers.get(options.port);
    if (previous) {
      await previous.kill();
      this.servers.delete(options.port);
    }

    const url = await this.route(sandbox, options.port, true);
    let server: Command;
    try {
      server = await sandbox.runCommand({
        cmd: "bash",
        args: ["-lc", command],
        cwd: vmCwd(options.cwd),
        detached: true,
        signal: options.signal,
      });
    } catch (error) {
      await this.route(sandbox, options.port, false).catch(() => {});
      throw error;
    }
    this.servers.set(options.port, server);
    // Whenever the server exits, now or hours later, its public route closes with it.
    void server.wait().catch(() => undefined).then(async () => {
      if (this.servers.get(options.port) !== server) return; // replaced or stopped already
      this.servers.delete(options.port);
      await this.route(sandbox, options.port, false).catch(() => {});
    });

    // Output streams only during the grace period. Piping it through
    // runCommand's stdout option would keep forwarding for as long as the
    // server lives, long after this call has returned.
    const watching = new AbortController();
    if (options.onOutput) void forwardLogs(server, options.onOutput, watching.signal);
    const exited = await Promise.race([
      server.wait().catch(() => undefined),
      sleep(SERVE_GRACE_MS, undefined, { signal: options.signal }).catch(() => undefined),
    ]).finally(() => watching.abort());
    if (options.signal?.aborted) {
      // Ctrl-C during startup cancels the serve, so the server must not stay up and public.
      this.servers.delete(options.port);
      await server.kill().catch(() => {});
      await this.route(sandbox, options.port, false);
      throw new Error("serve cancelled; the server was stopped");
    }
    if (!exited) return { url, running: true, oversized };

    this.servers.delete(options.port);
    await this.route(sandbox, options.port, false);
    const [stdout, stderr] = await Promise.all([exited.stdout(), exited.stderr()]);
    return { url, running: false, exitCode: exited.exitCode, stdout: clip(stdout), stderr: clip(stderr), oversized };
  }

  /** Stop the server serve started on this port and close its public route. The VM keeps running. */
  async stop(port: number): Promise<{ stopped: boolean; port: number; reason?: string }> {
    const sandbox = await this.connect();
    const server = this.servers.get(port);
    try {
      if (server) {
        await server.kill();
        this.servers.delete(port);
      }
    } finally {
      // Closed even when the kill fails or no server is tracked, so a later
      // process listening on this port is never public by accident.
      await this.route(sandbox, port, false);
    }
    return server ? { stopped: true, port } : { stopped: false, port, reason: `no server started by serve is running on port ${port}; its public route is closed` };
  }

  /** Ports with a server started by serve still tracked as running. */
  serving(): number[] {
    return [...this.servers.keys()];
  }

  /**
   * Open or close one port's public route and return its URL when opened. Each
   * change reads the routes only after the previous change has landed.
   */
  private route(sandbox: Sandbox, port: number, open: true): Promise<string>;
  private route(sandbox: Sandbox, port: number, open: false): Promise<void>;
  private route(sandbox: Sandbox, port: number, open: boolean): Promise<string | void> {
    const change = this.routeChanges.then((): Promise<string | void> => (open ? expose(sandbox, port) : unexpose(sandbox, port)));
    this.routeChanges = change.catch(() => {});
    return change;
  }

  /** Stop the VM. Its filesystem, installed dependencies included, is saved for next time. */
  async close(): Promise<void> {
    if (!this.sandbox) return;
    const sandbox = await this.sandbox.catch(() => undefined);
    this.sandbox = undefined;
    this.vmFiles = undefined;
    this.servers.clear();
    await sandbox?.stop().catch(() => {});
  }

  private connect(): Promise<Sandbox> {
    if (this.sandbox) return this.sandbox;
    // A created or resumed VM holds whatever its last session left: list it.
    this.vmFiles = undefined;
    this.sandbox = Sandbox.getOrCreate({
      name: this.opts.name,
      timeout: 30 * 60_000,
      ...credentials(),
    }).then(async (sandbox) => {
      await sandbox.runCommand("mkdir", ["-p", ROOT]);
      // Routes outlive the session that made them. A fresh session runs no
      // servers, so leftover public ports are closed before anything can bind them.
      if (sandbox.routes?.length) await sandbox.update({ ports: [] });
      return sandbox;
    }).catch((error) => {
      this.sandbox = undefined; // let the next run retry
      throw error;
    });
    return this.sandbox;
  }

  /**
   * The VM's files as the last run left them, or undefined when they must be
   * listed. Taking them clears them, so a run that fails partway leaves the
   * next one to list the VM again.
   */
  private takeVmFiles(): Map<string, string> | undefined {
    const known = this.vmFiles;
    this.vmFiles = undefined;
    // A server serve started may write to the workspace between runs.
    return this.servers.size ? undefined : known;
  }

  /**
   * VFS path → sha1 for every syncable file in the VM. Unpushable paths
   * (secrets) the VM made itself are left out, so they are never synced or deleted.
   */
  private async list(sandbox: Sandbox): Promise<Map<string, string>> {
    const result = await sandbox.runCommand({ cmd: "bash", args: ["-c", LIST_SCRIPT], cwd: ROOT });
    if (result.exitCode !== 0) throw new Error(`sandbox: listing failed: ${await result.stderr()}`);
    const files = new Map<string, string>();
    for (const line of (await result.stdout()).split("\n")) {
      const match = /^([0-9a-f]{40}) [ *]\.(\/.+)$/.exec(line);
      if (match && this.opts.canPush(match[2])) files.set(match[2], match[1]);
    }
    return files;
  }

  /**
   * Make the VM match the VFS. Returns the hash every synced path should now
   * have. Stats come from MongoFs's in-memory tree, so an unchanged file costs
   * no Mongo read: its sha is cached by version, and it is only sent when the
   * VM's copy differs.
   */
  private async push(sandbox: Sandbox, inSandbox: Map<string, string>): Promise<{ expected: Map<string, string>; oversized: string[] }> {
    const oversized: string[] = [];
    const entries: { path: string; version: string; sha?: string }[] = [];
    for (const path of this.opts.fs.getAllPaths()) {
      if (!this.opts.canPush(path) || skipped(path)) continue;
      const stat = await this.opts.fs.lstat(path);
      if (!stat.isFile) continue;
      if (stat.size >= syncLimitFor(path)) {
        oversized.push(path);
        continue;
      }
      const version = await this.version(path, stat);
      const cached = this.shas.get(path);
      entries.push({ path, version, sha: cached?.version === version ? cached.sha : undefined });
    }

    // Only files changed since their sha was last taken are read and hashed.
    const contents = new Map<string, Uint8Array>();
    await mapLimit(entries.filter((entry) => entry.sha === undefined), IO_CONCURRENCY, async (entry) => {
      const content = await this.opts.fs.readFileBuffer(entry.path);
      entry.sha = createHash("sha1").update(content).digest("hex");
      this.shas.set(entry.path, { version: entry.version, sha: entry.sha });
      contents.set(entry.path, content);
    });

    const expected = new Map<string, string>();
    const changed: string[] = [];
    for (const { path, sha } of entries) {
      expected.set(path, sha!);
      if (inSandbox.get(path) !== sha) changed.push(path);
    }
    const writes = await mapLimit(changed, IO_CONCURRENCY, async (path) => ({
      path: ROOT + path,
      content: contents.get(path) ?? (await this.opts.fs.readFileBuffer(path)),
    }));

    const stale = [...inSandbox.keys()].filter((path) => !expected.has(path));
    if (writes.length) await sandbox.writeFiles(writes);
    if (stale.length) {
      await sandbox.runCommand({ cmd: "rm", args: ["-f", "--", ...stale.map((p) => ROOT + p)] });
    }
    return { expected, oversized };
  }

  private async pull(sandbox: Sandbox, expected: Map<string, string>) {
    const after = await this.list(sandbox);
    const changed: string[] = [];
    const refused: string[] = [];

    for (const [path, sha] of after) {
      if (expected.get(path) === sha) continue;
      (this.opts.canPull(path) ? changed : refused).push(path);
    }
    const deletedInSandbox = [...expected.keys()].filter((path) => !after.has(path));

    // Read everything before writing anything: over budget means none of it lands.
    const maxFiles = this.opts.maxPullFiles ?? 100;
    const maxBytes = this.opts.maxPullBytes ?? MAX_LOCKFILE_BYTES;
    let discarded = changed.length > maxFiles ? `${changed.length} files changed, over the ${maxFiles}-file budget` : undefined;
    const oversized: string[] = [];
    const reads: { path: string; content: Uint8Array }[] = [];
    if (!discarded) {
      // One RPC per file, so a formatter's dozens of changes read concurrently;
      // a file removed or unreadable between listing and read is skipped.
      const fetched = await mapLimit(changed, IO_CONCURRENCY, (path) =>
        sandbox.readFileToBuffer({ path: ROOT + path }).then(
          (content) => ({ path, content }) as const,
          () => undefined,
        ),
      );
      let bytes = 0;
      for (const item of fetched) {
        if (!item?.content) continue;
        if (item.content.length >= syncLimitFor(item.path)) {
          oversized.push(item.path);
          continue;
        }
        bytes += item.content.length;
        if (bytes > maxBytes) {
          discarded = `more than ${maxBytes} bytes changed, over the write-back budget`;
          break;
        }
        reads.push({ path: item.path, content: item.content });
      }
    }
    if (discarded) return { written: [], refused: [...refused, ...changed], deletedInSandbox, oversized, discarded, after };

    // Concurrent writes into a new directory would each try to create it, so
    // parents are made one at a time first. A parent that cannot be made fails
    // its files' writes below, which refuses them as before.
    const parents = [...new Set(reads.map(({ path }) => posix.dirname(path)))].sort();
    for (const dir of parents) await this.opts.fs.mkdir(dir, { recursive: true }).catch(() => {});
    const landed = await mapLimit(reads, IO_CONCURRENCY, async ({ path, content }) => {
      try {
        await this.opts.fs.writeFile(path, content);
      } catch {
        return false; // e.g. the VFS has a directory at that path
      }
      this.shas.set(path, { version: await this.version(path), sha: after.get(path)! });
      return true;
    });
    const written: string[] = [];
    reads.forEach(({ path }, i) => (landed[i] ? written : refused).push(path));
    return { written, refused, deletedInSandbox, oversized, after };
  }

  /** What a VFS file's cached sha is keyed by. Both calls read MongoFs's in-memory tree. */
  private async version(path: string, stat?: { size: number; mtime: Date }): Promise<string> {
    const { size, mtime } = stat ?? (await this.opts.fs.lstat(path));
    return `${await this.opts.fs.revision(path)}:${size}:${mtime.getTime()}`;
  }
}

/** A workspace-relative cwd, resolved so "../../etc" cannot climb out of ROOT. */
function vmCwd(cwd?: string): string {
  return cwd ? posix.join(ROOT, posix.normalize(`/${cwd}`)) : ROOT;
}

/**
 * The public URL for a port, routing it first if needed. update() takes the
 * full port list, so the ports already routed are kept alongside the new one.
 */
async function expose(sandbox: Sandbox, port: number): Promise<string> {
  const routed = sandbox.routes.map((route) => route.port);
  if (!routed.includes(port)) {
    if (routed.length >= MAX_PORTS) throw new Error(`sandbox: already serving ${MAX_PORTS} ports, the most a VM can route`);
    await sandbox.update({ ports: [...routed, port] });
  }
  return sandbox.domain(port);
}

/** Drop one port's public route, keeping the rest. */
async function unexpose(sandbox: Sandbox, port: number): Promise<void> {
  const routed = sandbox.routes.map((route) => route.port);
  if (routed.includes(port)) await sandbox.update({ ports: routed.filter((p) => p !== port) });
}

function skipped(path: string): boolean {
  return path.split("/").some((segment) => SKIP_DIRS.includes(segment));
}

/** Runs fn over items with at most `limit` in flight, preserving order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) results[i] = await fn(items[i]);
    }),
  );
  return results;
}

/**
 * A Writable for runCommand that keeps everything written to it, for the
 * result, and forwards each piece as it arrives. Bytes are decoded as a
 * stream, so a character split across two chunks still comes out whole.
 */
function capture(name: "stdout" | "stderr", onOutput?: OnOutput): { stream: Writable; text: () => string } {
  const decoder = new StringDecoder("utf8");
  let text = "";
  const stream = new Writable({
    decodeStrings: false,
    write(chunk: string | Buffer, _encoding, done) {
      const piece = typeof chunk === "string" ? chunk : decoder.write(chunk);
      text += piece;
      if (piece && onOutput) {
        try {
          onOutput(piece, name);
        } catch {
          // A display callback that throws must not fail the command.
        }
      }
      done();
    },
  });
  return { stream, text: () => text + decoder.end() };
}

/** Forward a running command's output until the signal fires. */
async function forwardLogs(command: Command, onOutput: OnOutput, signal: AbortSignal): Promise<void> {
  try {
    for await (const log of command.logs({ signal })) {
      if (log.stream === "stdout" || log.stream === "stderr") onOutput(log.data, log.stream);
    }
  } catch {
    // Aborted at the end of the grace period, or the stream failed: either way only the display misses out.
  }
}

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const half = MAX_OUTPUT_CHARS / 2;
  return `${text.slice(0, half)}\n… ${text.length - MAX_OUTPUT_CHARS} chars elided …\n${text.slice(-half)}`;
}

/**
 * Access-token auth for non-Vercel environments. Without these three, the SDK
 * falls back to VERCEL_OIDC_TOKEN (from `vercel env pull` into .env.local).
 */
function credentials(): { token: string; teamId: string; projectId: string } | {} {
  const { VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId, VERCEL_PROJECT_ID: projectId } = process.env;
  return token && teamId && projectId ? { token, teamId, projectId } : {};
}
