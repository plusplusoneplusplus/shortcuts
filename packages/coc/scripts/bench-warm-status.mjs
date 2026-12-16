import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { streamChatActivity } from '../dist/server/streaming/sse-handler.js';

const directory = mkdtempSync(join(tmpdir(), 'coc-warm-status-bench-'));
const store = new SqliteProcessStore({ dbPath: join(directory, 'processes.db') });
const largeBytes = 4 * 1024 * 1024;
const warmBridge = { register: () => () => {}, getCurrentStatus: () => 'warm' };
const samples = [];
try {
    const timestamp = new Date('2026-01-01T00:00:00Z');
    await store.addProcess({
        id: 'chat', type: 'chat', status: 'completed', promptPreview: 'Warm fixture',
        fullPrompt: 'p'.repeat(largeBytes), result: 'r'.repeat(largeBytes),
        startTime: timestamp, metadata: { workspaceId: 'owner' },
        conversationTurns: Array.from({ length: 2000 }, (_, turnIndex) => ({
            turnIndex, role: turnIndex % 2 ? 'assistant' : 'user',
            provider: 'codex', content: `${turnIndex}:`.padEnd(4096, 'x'), timestamp,
            ...(turnIndex === 1999 ? { toolCalls: [{
                id: 'shell', name: 'bash', status: 'completed', startTime: timestamp, result: 'x'.repeat(largeBytes),
            }] } : {}),
        })),
    });
    for (let sample = 0; sample < 5; sample++) {
        const durations = {};
        for (const warmProvider of [undefined, 'codex']) {
            const events = [];
            let cleanup;
            try {
                const started = performance.now();
                const found = await streamChatActivity('chat', {
                    workspaceId: 'owner', warmOnly: true, warmProvider,
                }, { store, warmBridge }, {
                    send: (kind, data) => events.push({ kind, data }),
                    end: () => assert.fail('Warm streams must stay open'),
                    onClose: close => { cleanup = close; },
                });
                durations[warmProvider ? 'explicitProviderMs' : 'inferredProviderMs'] = +(performance.now() - started).toFixed(2);
                assert.equal(found, true);
                assert.deepEqual(events, [
                    { kind: 'warm_status', data: { status: 'warm' } },
                    { kind: 'heartbeat', data: {} },
                ]);
            } finally {
                cleanup?.();
            }
        }
        samples.push(durations);
    }
    console.log(JSON.stringify({
        node: process.version, platform: `${process.platform}-${process.arch}`,
        fixture: { turns: 2000, contentBytes: 4096, fullPromptBytes: largeBytes, resultBytes: largeBytes, lastToolOutputBytes: largeBytes },
        mediansMs: Object.fromEntries(Object.keys(samples[0]).map(key => [key, samples.map(sample => sample[key]).sort((a, b) => a - b)[2]])),
        samples,
    }, null, 2));
} finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
}
