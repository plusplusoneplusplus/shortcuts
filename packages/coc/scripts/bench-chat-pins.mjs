import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createChatReadOps } from '../dist/server/processes/chat-read-ops.js';

const directory = mkdtempSync(join(tmpdir(), 'coc-chat-pins-bench-'));
const store = new SqliteProcessStore({ dbPath: join(directory, 'processes.db') });
const reads = createChatReadOps({ store });
const samples = [];
const largeBytes = 4 * 1024 * 1024;
try {
    const timestamp = new Date('2026-01-01T00:00:00Z');
    for (const count of [2, 2000]) {
        const id = `chat-${count}`;
        const turns = Array.from({ length: count }, (_, turnIndex) => ({
            turnIndex, role: turnIndex % 2 ? 'assistant' : 'user',
            content: `message-${turnIndex}`, timestamp,
        }));
        turns.at(-1).toolCalls = [{
            id: 'shell', name: 'bash', status: 'completed', startTime: timestamp,
            result: 'x'.repeat(largeBytes),
        }];
        await store.addProcess({
            id, type: 'chat', status: 'completed', promptPreview: 'Pin fixture',
            fullPrompt: 'p'.repeat(largeBytes), result: 'r'.repeat(largeBytes),
            startTime: timestamp, metadata: { workspaceId: `workspace-${count}` },
            conversationTurns: turns,
        });
        store.pinTurn(id, 0, timestamp.toISOString());
    }

    for (let sample = 0; sample < 5; sample++) {
        const measurements = {};
        for (const count of [2, 2000]) {
            const started = performance.now();
            const result = await reads.pinnedTurns(`queue_chat-${count}`, `workspace-${count}`);
            measurements[`${count}TurnsMs`] = +(performance.now() - started).toFixed(2);
            assert.deepEqual(result.turns.map(turn => [turn.turnIndex, turn.content]), [[0, 'message-0']]);
            assert.equal(result.process.metadata.workspaceId, `workspace-${count}`);
            assert.equal(await reads.pinnedTurns(`chat-${count}`, 'foreign-workspace'), undefined);
        }
        samples.push(measurements);
    }
    console.log(JSON.stringify({
        node: process.version, platform: `${process.platform}-${process.arch}`,
        fixture: { workspaces: 2, turnCounts: [2, 2000], fullPromptBytes: largeBytes, resultBytes: largeBytes, lastToolOutputBytes: largeBytes },
        mediansMs: Object.fromEntries(Object.keys(samples[0]).map(key => [key, samples.map(sample => sample[key]).sort((a, b) => a - b)[2]])),
        samples,
    }, null, 2));
} finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
}
