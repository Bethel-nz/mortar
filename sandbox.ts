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
// Reads to Mongo and the VM API are round-trips; a formatter or codemod can
// touch dozens of files per run, so they go over the wire concurrently.
const READ_CONCURRENCY = 8;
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
  /** sha1 per VFS path, keyed by the revision it was computed at. */
  private shas = new Map<string, { rev: number; sha: string }>();
  /** Long-running servers started by serve, one per port. */
  private servers = new Map<number, Command>();
  /**
   * Route changes run one at a time. update() takes the full port list, so two
   * changes built from the same snapshot of routes could undo each other and
   * reopen a port that was just closed.
   */
  private routeChanges: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: SandboxRunnerOptions) {}

  async run(command: string, options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
    const sandbox = await this.connect();
    const before = await this.list(sandbox);
    const { expected, oversized } = await this.push(sandbox, before);

    const result = await sandbox.runCommand({
      cmd: "bash",
      args: ["-lc", command],
      cwd: vmCwd(options.cwd),
      timeoutMs: options.timeoutMs ?? 5 * 60_000,
      signal: options.signal,
    });
    const [stdout, stderr] = await Promise.all([result.stdout(), result.stderr()]);

    const pulled = await this.pull(sandbox, expected);
    return {
      exitCode: result.exitCode,
      stdout: clip(stdout),
      stderr: clip(stderr),
      ...pulled,
      oversized: [...new Set([...oversized, ...pulled.oversized])],
    };
  }

  /**
   * Start a long-running server (a dev server, a preview) in the VM and route
   * a public URL to its port. The workspace is pushed first; nothing is pulled
   * back, since a server never finishes. A server already on that port is
   * stopped first, so calling serve again restarts it. Later runs push
   * workspace edits into the VM, so a server with hot reload picks them up.
   */
  async serve(command: string, options: { port: number; cwd?: string; signal?: AbortSignal }): Promise<ServeResult> {
    const sandbox = await this.connect();
    const { oversized } = await this.push(sandbox, await this.list(sandbox));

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

    const exited = await Promise.race([
      server.wait().catch(() => undefined),
      sleep(SERVE_GRACE_MS, undefined, { signal: options.signal }).catch(() => undefined),
    ]);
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
    this.servers.clear();
    await sandbox?.stop().catch(() => {});
  }

  private connect(): Promise<Sandbox> {
    this.sandbox ??= Sandbox.getOrCreate({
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

  /** Make the VM match the VFS. Returns the hash every synced path should now have. */
  private async push(sandbox: Sandbox, inSandbox: Map<string, string>): Promise<{ expected: Map<string, string>; oversized: string[] }> {
    const expected = new Map<string, string>();
    const oversized: string[] = [];
    const writes: { path: string; content: Uint8Array }[] = [];

    const paths = this.opts.fs.getAllPaths().filter((path) => this.opts.canPush(path) && !skipped(path));
    const synced = await mapLimit(paths, READ_CONCURRENCY, async (path) => {
      const stat = await this.opts.fs.lstat(path);
      if (!stat.isFile) return undefined;
      if (stat.size >= syncLimitFor(path)) return { kind: "over" as const, path };
      const { sha, content } = await this.hash(path);
      return { kind: "sync" as const, path, sha, content, changed: inSandbox.get(path) !== sha };
    });
    for (const entry of synced) {
      if (!entry) continue;
      if (entry.kind === "over") {
        oversized.push(entry.path);
        continue;
      }
      expected.set(entry.path, entry.sha);
      if (entry.changed) {
        writes.push({ path: ROOT + entry.path, content: entry.content ?? (await this.opts.fs.readFileBuffer(entry.path)) });
      }
    }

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
      const fetched = await mapLimit(changed, READ_CONCURRENCY, (path) =>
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
    if (discarded) return { written: [], refused: [...refused, ...changed], deletedInSandbox, oversized, discarded };

    const written: string[] = [];
    for (const { path, content } of reads) {
      try {
        await this.opts.fs.writeFile(path, content);
      } catch {
        refused.push(path); // e.g. the VFS has a directory at that path
        continue;
      }
      this.shas.set(path, { rev: await this.opts.fs.revision(path), sha: after.get(path)! });
      written.push(path);
    }
    return { written, refused, deletedInSandbox, oversized };
  }

  /** sha1 of a VFS file, cached by revision. Returns the bytes when it had to read them. */
  private async hash(path: string): Promise<{ sha: string; content?: Uint8Array }> {
    const rev = await this.opts.fs.revision(path);
    const cached = this.shas.get(path);
    if (cached?.rev === rev) return { sha: cached.sha };
    const content = await this.opts.fs.readFileBuffer(path);
    const sha = createHash("sha1").update(content).digest("hex");
    this.shas.set(path, { rev, sha });
    return { sha, content };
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
