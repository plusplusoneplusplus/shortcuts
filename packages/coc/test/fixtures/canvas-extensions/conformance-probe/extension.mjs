// Conformance probe: records what a Copilot extension observes from its host, so the same
// script can run under the real Copilot CLI and under CoC and the two recordings compared.
// Records go to probe-records.jsonl beside this file, one JSON object per line.
import { appendFileSync } from 'node:fs';
import { joinSession, createCanvas } from '@github/copilot-sdk/extension';

const out = new URL('./probe-records.jsonl', import.meta.url);
const record = value => appendFileSync(out, JSON.stringify(value) + '\n');

/** Shape of a value: key names and value kinds, never volatile ids or text. */
function shape(value, depth = 0) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return depth > 3 ? 'array' : value.length ? [shape(value[0], depth + 1)] : [];
    if (typeof value !== 'object') return typeof value;
    if (depth > 3) return 'object';
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, shape(value[key], depth + 1)]));
}

// Read-only calls public extensions make (awesome-copilot survey), plus the ones CoC answers today.
const RPC_PROBES = [
    ['mcp.list', s => s.rpc.mcp.list()],
    ['tools.getCurrentMetadata', s => s.rpc.tools.getCurrentMetadata()],
    ['model.list', s => s.rpc.model.list()],
    ['model.getCurrent', s => s.rpc.model.getCurrent()],
    ['metadata.snapshot', s => s.rpc.metadata.snapshot()],
    ['metadata.isProcessing', s => s.rpc.metadata.isProcessing()],
    ['usage.getMetrics', s => s.rpc.usage.getMetrics()],
    ['canvas.list', s => s.rpc.canvas.list()],
    ['canvas.listOpen', s => s.rpc.canvas.listOpen()],
    ['skills.list', s => s.rpc.skills.list()],
    ['extensions.list', s => s.rpc.extensions.list()],
    ['mcp.listConfigured', s => s.rpc.mcp.listConfigured()],
    ['agent.getCurrent', s => s.rpc.agent.getCurrent()],
    ['agent.list', s => s.rpc.agent.list()],
    ['mode.get', s => s.rpc.mode.get()],
    ['name.get', s => s.rpc.name.get()],
    ['plan.read', s => s.rpc.plan.read()],
    ['workspaces.getWorkspace', s => s.rpc.workspaces.getWorkspace()],
];

const session = await joinSession({
    tools: [{
        name: 'probe_tool',
        description: 'Conformance probe tool. Returns the text it was given.',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        skipPermission: true,
        handler: async args => {
            record({ kind: 'tool', name: 'probe_tool', args });
            return `probe:${args.text}`;
        },
    }],
    commands: [{
        name: 'probe',
        description: 'Conformance probe command.',
        handler: async ctx => record({ kind: 'command', name: 'probe', args: ctx.args ?? '' }),
    }],
    hooks: {
        onUserPromptSubmitted: async input => { record({ kind: 'hook', name: 'onUserPromptSubmitted', input: shape(input) }); },
        onPreToolUse: async input => { record({ kind: 'hook', name: 'onPreToolUse', tool: input.toolName }); },
        onPostToolUse: async input => { record({ kind: 'hook', name: 'onPostToolUse', tool: input.toolName }); },
    },
    canvases: [createCanvas({
        id: 'probe',
        displayName: 'Conformance probe',
        description: 'Records host behaviour for conformance tests.',
        open: ctx => {
            record({ kind: 'canvas.open', request: shape(ctx) });
            return { title: 'Probe', url: 'http://127.0.0.1:9/' };
        },
        actions: [
            {
                name: 'rpc_probe',
                description: 'Call read-only session.rpc methods and record the outcomes.',
                handler: async () => {
                    for (const [method, call] of RPC_PROBES) {
                        try {
                            record({ kind: 'rpc', method, ok: true, result: shape(await call(session)) });
                        } catch (error) {
                            record({ kind: 'rpc', method, ok: false, code: error?.code ?? null });
                        }
                    }
                    return 'done';
                },
            },
            {
                name: 'send_and_wait',
                description: 'Send a prompt with sendAndWait and record the reply.',
                inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
                handler: async ctx => {
                    try {
                        const reply = await session.sendAndWait({ prompt: ctx.input.prompt }, 20_000);
                        record({ kind: 'sendAndWait', ok: true, type: reply?.type ?? null, content: reply?.data?.content ?? null });
                    } catch (error) {
                        record({ kind: 'sendAndWait', ok: false, error: String(error?.message ?? error).slice(0, 80) });
                    }
                    return 'done';
                },
            },
        ],
    })],
});

record({ kind: 'joined', workspacePath: typeof session.workspacePath });
let lastDelta;
session.on(event => {
    // Streaming deltas collapse to one record per run so recordings stay stable.
    if (event.type.endsWith('_delta') && event.type === lastDelta) return;
    lastDelta = event.type.endsWith('_delta') ? event.type : undefined;
    record({ kind: 'event', type: event.type, ...(event.ephemeral ? { ephemeral: true } : {}), data: shape(event.data) });
});
