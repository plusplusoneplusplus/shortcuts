---
name: canvas
description: Build an interactive canvas (dashboard, widget, live chart or tool) that runs code beside the chat. Use when the user selects /canvas or asks for something interactive.
metadata:
  author: CoC
  version: "0.0.3"
---

# Canvas

A canvas is interactive: it runs code. Build one when this skill is selected. The text after `/canvas` is the request. Examples include `/canvas build an interactive revenue dashboard` and `/canvas make a filterable log viewer`.

If the remaining request is empty, ask what the user wants built. Do not create an empty canvas.

If the request is for something static (a plan, report, notes, code file, Mermaid or Excalidraw diagram, or SVG image), use the `artifact` skill and `write_artifact` instead, and briefly say so. For Kusto results use `kusto_query`.

When the request includes a canvas ID or clearly refers to a canvas in the conversation, call `read_canvas` before changing it. If more than one canvas could be the target, ask which one to use.

## Extension packages

`extension_canvas` publishes a managed, conversation-owned copy of an absolute staged
`extension.mjs` and explicit `assets: [{ path, sourcePath }]`. Stage source in the owning checkout,
a registered group member, or an authorized temporary directory. Copy persisted
source into staging before editing it. Create with `sourcePath`
and `declaredCanvasId`; update with saved `canvasId` and `expectedRevision`. Updates
replace the full asset set; omitted input preserves saved input. Use `read_canvas`
for the source path, asset locations and revision. Inspect/edit source by path.

The live `canvasExtensions.enabled` setting permits Node execution with filesystem
and network access. This requires a write-capable turn and follows tool approval
policy. A separate HOME and desktop guest provide isolation, not a Node sandbox.
Package only self-contained code and explicit assets; compile browser JSX yourself
before staging it. CoC installs no dependencies. Entry limit: 512 KiB; assets: 20,
8 MiB each; package: 32 MiB; host startup: 60 seconds.

The UI mounts in the local CoC desktop unified panel; other views show the
desktop-open affordance. Include the returned `canvas://<id>` marker.
Source and `session.workspacePath` state persist across close, archive and restart.
This complete `extension.mjs` is all you need; do not search the disk for the SDK.
State is package-scoped; write atomically and reload on open:

```js
import { joinSession, createCanvas } from '@github/copilot-sdk/extension';
import { createServer } from 'node:http';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

async function loadState(workspacePath, fallback) {
  try { return JSON.parse(await readFile(join(workspacePath, 'state.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
async function saveState(workspacePath, value) {
  const target = join(workspacePath, 'state.json');
  const temporary = join(workspacePath, `.state-${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(value));
  await rename(temporary, target);
}

const servers = new Map();
let session;
const read = () => loadState(session.workspacePath, { count: 0 });
session = await joinSession({ canvases: [createCanvas({
  id: 'counter', displayName: 'Counter', description: 'A persistent counter',
  async open({ instanceId }) {
    await read(); // Reload saved state before opening.
    const server = createServer(async (_req, res) => {
      try {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<h1>Count: ${(await read()).count}</h1><button onclick="location.reload()">Refresh</button>`);
      } catch { res.writeHead(500).end('Cannot read state'); }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    servers.set(instanceId, server);
    return { title: 'Counter', url: `http://127.0.0.1:${server.address().port}/` };
  },
  actions: [
    { name: 'set_count', description: 'Save the count',
      inputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false },
      async handler({ input }) {
        if (!Number.isSafeInteger(input?.count)) throw new Error('count must be an integer');
        const state = { count: input.count };
        await saveState(session.workspacePath, state);
        return state;
      } },
    { name: 'get_count', description: 'Read the saved count',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: read },
  ],
  async onClose({ instanceId }) {
    const server = servers.get(instanceId);
    servers.delete(instanceId);
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  },
})] });
```

Use `list_canvas_capabilities`, `manage_canvas` open/close/reload, and
`invoke_canvas_action` for later operations. Close preserves source/input/state.
Reload and replacement discard runtime memory and unsaved page input, preserve
application files, and never replay failed actions. `manage_canvas` delete
permanently removes the generated package, all its instances and state. Deleting
the owning chat does the same. Installed extensions reject permanent deletion.

Packages and application state are machine-local and excluded from snapshots.
Interactive applications have no generic offline HTML export. Persisted unsupported
artifact records are retired; missing transcript embeds use normal missing-canvas
behavior. Markdown, code, SVG and Excalidraw retain their ordinary exports.
