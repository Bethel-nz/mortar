# mortar

A workspace for a coding agent. The agent gets a filesystem in MongoDB, a shell, and a VM to run
code in, and is free to work inside them. One policy file sets the limits.

- **Vercel AI SDK** (`streamText` + tools) runs the loop.
- **[@vyr-e/mongo-vfs](https://www.npmjs.com/package/@vyr-e/mongo-vfs)** is the filesystem. Bash
  explores; `search_replace` and `apply_patch` edit by sending only what changed.
- **[@vyr-e/latch](https://www.npmjs.com/package/@vyr-e/latch)** decides which tool calls run.
  `latch.yaml` drives both the runtime gate and the permissions section of the system prompt.
- **[Vercel Sandbox](https://vercel.com/docs/sandbox)** runs real code in a microVM that mirrors
  the workspace. Files a command creates or changes are written back to MongoDB.

## Run

Needs MongoDB. The default is `127.0.0.1:27017`; set `MONGODB_URI` in `.env` to use another one (a free
MongoDB Atlas cluster works).

## Footprint

The host process only runs the model loop, the terminal UI, and the file layer, so a small VPS is
enough. Code execution happens in the Vercel Sandbox microVM, not on the host. MongoDB stores the
workspace's text files, not build outputs or binaries. Running on an EC2 instance, the agent used about
125 MB of memory after building and serving a React app.

Each run lists the VM once, at the end, instead of twice. The runner keeps that closing listing
and uses it as the starting state for the next run. The full listing comes back for a new runner,
a created or resumed VM, a run after an error, and any run while a `serve` server is up. Only VFS
files whose version (rev, size, mtime) changed since the last sync are re-read from MongoDB and
sent. Unchanged files cost an in-memory stat. Write-back to MongoDB runs 8 files at a time instead
of one by one. While a command runs, its last output line shows next to the spinner.

```sh
bun install
cp .env.example .env    # set META_API_KEY
bun agent.ts            # optional first arg: model id
```

`serve` starts a long-running server (a dev server, a preview) in the same VM and returns a public
`https://….vercel.run` URL for its port, so you can open what the agent built in a browser. The
server has to listen on `0.0.0.0`. `stop_server` stops it by port, with no approval needed.

The `run` and `serve` tools need Vercel credentials: `bunx vercel link && bunx vercel env pull` (the token
lasts about 12 hours). `.env.example` lists the access-token alternative.

In the prompt, `@path` attaches a file or directory listing to your message, and `@` alone opens a
picker. `!command` runs a command in the workspace shell yourself, with no model and no approval.
`AUTO_APPROVE=1` skips approval prompts.

## Policy

`latch.yaml` lets the agent read and edit freely, asks before every `bash`, `run`, and `serve` call, denies
deletes, and blocks `/.vault/**` and `.env` files on every tool. The same path list is enforced
inside MongoFs, and only files the policy allows are copied into or out of the VM. Deletes in the
VM never reach MongoDB.

```sh
bunx latch validate
bun test                # needs MongoDB; uses a fake VM, no Vercel credentials
bun export.ts ./out     # copy the workspace to disk, protected paths skipped
```
