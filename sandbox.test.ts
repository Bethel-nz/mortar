/**
 * Sync tests for SandboxRunner against the real latch policy and a real
 * MongoFs workspace. @vercel/sandbox is replaced by a fake whose
 * /vercel/workspace is a local temp dir, so this runs without Vercel credentials.
 *
 *   bun test sandbox.test.ts      (needs mongod on 127.0.0.1:27017)
 */
import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { createGate, loadPolicy } from "@vyr-e/latch";
import { MongoFs } from "@vyr-e/mongo-vfs";

const dir = await mkdtemp(join(tmpdir(), "mortar-sandbox-"));
const local = (path: string) => path.replace(/^\/vercel\/workspace/, dir);
// Output names the temp dir by its real path (/private/var on macOS); show it as the VM path.
const realDir = await realpath(dir);
const vmPaths = (text: string) => text.replaceAll(realDir, "/vercel/workspace");

// Every command the fake VM ran, and every writeFiles batch, so tests can see what a run cost.
const vmCalls: string[] = [];
const isListing = (call: string) => call.includes("sha1sum");

/** Read a pipe to the end, passing each decoded chunk on as it arrives, like the SDK's log stream. */
async function pump(from: ReadableStream<Uint8Array>, to?: Writable): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const bytes of from) {
    const piece = vmPaths(decoder.decode(bytes, { stream: true }));
    text += piece;
    to?.write(piece);
  }
  return text;
}

const fake = {
  async runCommand(
    cmdOrParams: string | { cmd: string; args?: string[]; cwd?: string; stdout?: Writable; stderr?: Writable },
    positional?: string[],
  ) {
    const params = typeof cmdOrParams === "string" ? { cmd: cmdOrParams, args: positional } : cmdOrParams;
    vmCalls.push([params.cmd, ...(params.args ?? [])].join(" "));
    const proc = Bun.spawn([params.cmd, ...(params.args ?? []).map(local)], {
      cwd: local(params.cwd ?? "/vercel/workspace"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      pump(proc.stdout, "stdout" in params ? params.stdout : undefined),
      pump(proc.stderr, "stderr" in params ? params.stderr : undefined),
      proc.exited,
    ]);
    return { exitCode, stdout: async () => stdout, stderr: async () => stderr };
  },
  async writeFiles(files: { path: string; content: Uint8Array }[]) {
    vmCalls.push(`writeFiles ${files.map((file) => file.path).join(" ")}`);
    for (const file of files) {
      await mkdir(dirname(local(file.path)), { recursive: true });
      await writeFile(local(file.path), file.content);
    }
  },
  async readFileToBuffer({ path }: { path: string }) {
    return existsSync(local(path)) ? readFile(local(path)) : null;
  },
  async stop() {},
};
mock.module("@vercel/sandbox", () => ({ Sandbox: { getOrCreate: async () => fake } }));

const { SandboxRunner } = await import("./sandbox.ts");
const { policy } = loadPolicy(new URL("./latch.yaml", import.meta.url).pathname);
const gate = createGate({ policy });
const fs = await MongoFs.open("mongodb://127.0.0.1:27017", { db: "vfs", workspace: "mortar-sandbox-test" });
const runner = new SandboxRunner({
  fs,
  name: "test",
  canPush: (path) => gate.check("fs.read", { path }).effect === "allow",
  canPull: (path) => gate.check("fs.write", { path }).effect === "allow",
});

afterAll(async () => {
  await runner.close();
  await budgeted.close();
  await fs.destroy();
});

test("pushes the workspace and writes command output back as files", async () => {
  await fs.writeFile("/src/a.txt", "hello\n");
  const result = await runner.run("mkdir -p out && tr a-z A-Z < src/a.txt > out/upper.txt && echo done");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("done\n");
  expect(result.written).toEqual(["/out/upper.txt"]);
  expect(await fs.readFile("/out/upper.txt")).toBe("HELLO\n");
});

test("sees VFS edits made between runs", async () => {
  await fs.searchReplace("/src/a.txt", "hello", "bye");
  const result = await runner.run("cat src/a.txt");
  expect(result.stdout).toBe("bye\n");
  expect(result.written).toEqual([]);
});

test("runs in a workspace subdirectory", async () => {
  const result = await runner.run("pwd && echo x > here.txt", { cwd: "/src" });
  expect(result.stdout.trim()).toEndWith("/src");
  expect(result.written).toEqual(["/src/here.txt"]);
});

test("cannot cwd its way out of the workspace root", async () => {
  const escape = await runner.run("pwd", { cwd: "/../../.." });
  expect(escape.stdout.trim()).toBe("/vercel/workspace");
  const relative = await runner.run("pwd", { cwd: "src/.." });
  expect(relative.stdout.trim()).toBe("/vercel/workspace");
});

test("syncs lockfiles over 1 MiB and reports other oversized files", async () => {
  // 1.5 MiB of lockfile: over the ordinary per-file limit, under the lockfile one.
  const lock = "x".repeat(1024 * 1024 + 512);
  await fs.writeFile("/package-lock.json", lock);
  const seen = await runner.run("wc -c < package-lock.json");
  expect(seen.stdout.trim()).toBe(String(lock.length));
  expect(seen.oversized).toEqual([]);

  // A regular file past 1 MiB is reported, not written back — and since the
  // mirror must match the VFS, the next run cleans it out of the VM.
  const blob = await runner.run("head -c 1048576 /dev/zero > data.bin");
  expect(blob.written).toEqual([]);
  expect(blob.oversized).toEqual(["/data.bin"]);
  expect(await fs.exists("/data.bin")).toBe(false);

  const cleanup = await runner.run("test -e data.bin && echo present || echo gone");
  expect(cleanup.stdout.trim()).toBe("gone");
  await fs.rm("/package-lock.json");
});

test("keeps dependency dirs in the VM", async () => {
  const result = await runner.run("mkdir -p node_modules/pkg && echo x > node_modules/pkg/index.js");
  expect(result.written).toEqual([]);
  expect(await fs.exists("/node_modules/pkg/index.js")).toBe(false);
});

test("never pushes or pulls protected paths", async () => {
  await fs.writeFile("/.env", "SECRET=1\n");
  const pushed = await runner.run("cat .env");
  expect(pushed.exitCode).not.toBe(0);

  const pulled = await runner.run("echo LEAK=1 > app.env && mkdir -p .vault && echo k > .vault/key");
  expect(pulled.written).toEqual([]);
  expect(await fs.readFile("/.env")).toBe("SECRET=1\n");
  expect(await fs.exists("/app.env")).toBe(false);
  expect(await fs.exists("/.vault/key")).toBe(false);
});

test("reports deletions without propagating them, then restores the file", async () => {
  const deleted = await runner.run("rm src/a.txt");
  expect(deleted.deletedInSandbox).toEqual(["/src/a.txt"]);
  expect(await fs.exists("/src/a.txt")).toBe(true);

  const restored = await runner.run("cat src/a.txt");
  expect(restored.stdout).toBe("bye\n");
});

test("removes VM files the workspace does not have", async () => {
  // A runner only trusts its own record of the VM within one session; a new
  // one (a restart, a resumed VM) lists the VM and finds the stray file.
  await writeFile(join(dir, "stray.txt"), "stray\n");
  const fresh = new SandboxRunner({ fs, name: "test", canPush: () => true, canPull: () => true });
  const result = await fresh.run("test -e stray.txt && echo present || echo gone");
  expect(result.stdout).toBe("gone\n");
});

test("pulls binary output byte for byte", async () => {
  const result = await runner.run("printf '\\x00\\xff\\x10' > blob.bin");
  expect(result.written).toEqual(["/blob.bin"]);
  expect([...(await fs.readFileBuffer("/blob.bin"))]).toEqual([0, 255, 16]);
});

test("streams output to onOutput before the command finishes", async () => {
  const chunks: string[] = [];
  let finished = false;
  let sawFirst!: () => void;
  const first = new Promise<void>((resolve) => (sawFirst = resolve));
  const running = runner.run("echo first; sleep 1; echo second >&2", {
    onOutput: (chunk, stream) => {
      chunks.push(`${stream}:${chunk}`);
      if (chunk.includes("first")) sawFirst();
    },
  });
  void running.finally(() => (finished = true));

  await first;
  expect(finished).toBe(false);
  const result = await running;
  expect(chunks).toEqual(["stdout:first\n", "stderr:second\n"]);
  // The result is what it was before streaming: the whole output.
  expect(result.stdout).toBe("first\n");
  expect(result.stderr).toBe("second\n");
});

test("a run with no workspace changes reads nothing from Mongo and skips the opening listing", async () => {
  for (const i of [1, 2, 3, 4, 5]) await fs.writeFile(`/many/${i}.txt`, `${i}\n`);
  await runner.run("true"); // syncs them, and leaves the runner a record of the VM

  const reads = spyOn(fs, "readFileBuffer");
  const fetches = fs.contentFetches;
  vmCalls.length = 0;
  const result = await runner.run("cat many/3.txt");
  expect(reads).not.toHaveBeenCalled();
  reads.mockRestore();
  expect(fs.contentFetches).toBe(fetches);
  // The command, then the closing listing; no opening listing and nothing sent.
  expect(vmCalls.map((call) => (isListing(call) ? "list" : call))).toEqual(["bash -lc cat many/3.txt", "list"]);
  expect(result.stdout).toBe("3\n");
  expect(result.written).toEqual([]);
});

test("a VFS edit between runs reaches the VM, and only that file is sent", async () => {
  await fs.searchReplace("/many/2.txt", "2", "two");
  vmCalls.length = 0;
  const result = await runner.run("cat many/2.txt");
  expect(result.stdout).toBe("two\n");
  expect(vmCalls.filter((call) => call.startsWith("writeFiles"))).toEqual(["writeFiles /vercel/workspace/many/2.txt"]);
});

test("an edit by another MongoFs instance reaches the VM", async () => {
  // Another agent on the same workspace: its write arrives over the change stream.
  const other = await MongoFs.open("mongodb://127.0.0.1:27017", { db: "vfs", workspace: "mortar-sandbox-test" });
  const rev = await fs.revision("/many/4.txt");
  await other.writeFile("/many/4.txt", "four\n");
  await other.close();
  for (let i = 0; i < 100 && (await fs.revision("/many/4.txt")) === rev; i++) await Bun.sleep(20);

  const result = await runner.run("cat many/4.txt");
  expect(result.stdout).toBe("four\n");
});

test("a file deleted and recreated at the same rev and size still reaches the VM", async () => {
  // Revs restart at 1 after a delete, so a sha cached by rev alone would match the old body.
  await fs.writeFile("/again.txt", "aaaa");
  expect((await runner.run("cat again.txt")).stdout).toBe("aaaa");
  await fs.rm("/again.txt");
  await fs.writeFile("/again.txt", "bbbb");
  expect((await runner.run("cat again.txt")).stdout).toBe("bbbb");
});

test("a VFS delete between runs removes the file from the VM", async () => {
  await fs.rm("/many/5.txt");
  const result = await runner.run("test -e many/5.txt && echo present || echo gone");
  expect(result.stdout).toBe("gone\n");
  expect(result.deletedInSandbox).toEqual([]);
});

test("writes many files into a new directory concurrently", async () => {
  const result = await runner.run("mkdir -p deep/er && for i in 1 2 3 4 5 6 7 8 9 10; do echo $i > deep/er/$i.txt; done");
  expect(result.refused).toEqual([]);
  expect(result.written.sort()).toEqual([1, 10, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => `/deep/er/${i}.txt`));
  expect(await fs.readFile("/deep/er/7.txt")).toBe("7\n");
});

test("a failed run leaves the next one to list the VM", async () => {
  await runner.run("true");
  const listing = spyOn(fake, "runCommand").mockImplementationOnce(async () => {
    throw new Error("VM unreachable");
  });
  await expect(runner.run("true")).rejects.toThrow("VM unreachable");
  listing.mockRestore();

  vmCalls.length = 0;
  await runner.run("true");
  expect(vmCalls.filter(isListing).length).toBe(2);
});

// A tight budget so a few files stand in for a build's output.
const budgeted = new SandboxRunner({
  fs,
  name: "test",
  canPush: (path) => gate.check("fs.read", { path }).effect === "allow",
  canPull: (path) => gate.check("fs.write", { path }).effect === "allow",
  maxPullFiles: 3,
  maxPullBytes: 1000,
});

test("drops the whole write-back when a run changes too many files", async () => {
  const writes = spyOn(fs, "writeFile");
  const mkdirs = spyOn(fs, "mkdir");
  const result = await budgeted.run("mkdir -p gen && for i in 1 2 3 4; do echo $i > gen/$i.txt; done");
  expect(writes).not.toHaveBeenCalled();
  expect(mkdirs).not.toHaveBeenCalled();
  writes.mockRestore();
  mkdirs.mockRestore();
  expect(result.written).toEqual([]);
  expect(result.refused.sort()).toEqual(["/gen/1.txt", "/gen/2.txt", "/gen/3.txt", "/gen/4.txt"]);
  expect(result.discarded).toContain("4 files");
  expect(await fs.exists("/gen/1.txt")).toBe(false);

  // The VM persists, so discarded output must not linger there either.
  const next = await budgeted.run("ls gen 2>/dev/null | wc -l");
  expect(next.stdout.trim()).toBe("0");
});

test("drops the whole write-back when output exceeds the byte budget", async () => {
  const result = await budgeted.run("echo x > small.txt && head -c 2000 /dev/zero > big.bin");
  expect(result.written).toEqual([]);
  expect(result.discarded).toContain("bytes");
  expect(await fs.exists("/small.txt")).toBe(false);
  expect(await fs.exists("/big.bin")).toBe(false);
});

test("writes back output within budget", async () => {
  const result = await budgeted.run("echo ok > within.txt");
  expect(result.written).toEqual(["/within.txt"]);
  expect(result.discarded).toBeUndefined();
});

test("keeps build output dirs in the VM", async () => {
  const result = await runner.run("mkdir -p dist .output && echo x > dist/a.js && echo y > .output/b.js");
  expect(result.written).toEqual([]);
  expect(await fs.exists("/dist/a.js")).toBe(false);
});
