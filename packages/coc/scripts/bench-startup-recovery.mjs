import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { sweepOrphanedRunningProcesses } from '../dist/server/processes/finalize-orphaned-turn.js';

const directory = mkdtempSync(join(tmpdir(), 'coc-startup-recovery-bench-'));
const store = new SqliteProcessStore({ dbPath: join(directory, 'processes.db') });
const candidates = 4;
const turnsPerChat = 2000;
const contentBytes = 4096;
const samples = [];
let hydratedTurns = 0;
const reads = {};

for (const method of ['getAllProcesses', 'getProcess', 'getProcessInfo', 'getConversationTurns']) {
    const original = store[method].bind(store);
    store[method] = async (...args) => {
        reads[method] = (reads[method] ?? 0) + 1;
        const result = await original(...args);
        const processes = method === 'getAllProcesses' ? result : method === 'getConversationTurns' ? [] : [result];
        hydratedTurns += method === 'getConversationTurns'
            ? result.length
            : processes.reduce((sum, process) => sum + (process?.conversationTurns?.length ?? 0), 0);
        return result;
    };
}

try {
    const timestamp = new Date('2026-01-01T00:00:00Z');
    for (let index = 0; index < candidates; index++) {
        await store.addProcess({
            id: `chat-${index}`, type: 'chat', status: 'running',
            promptPreview: 'Recovery fixture', fullPrompt: 'Fixture prompt',
            startTime: timestamp, metadata: { workspaceId: `workspace-${index % 2}` },
            conversationTurns: Array.from({ length: turnsPerChat }, (_, turnIndex) => ({
                turnIndex, role: turnIndex % 2 ? 'assistant' : 'user',
                content: `${turnIndex}:`.padEnd(contentBytes, 'x'), timestamp,
            })),
        });
    }

    for (let sample = 0; sample < 5; sample++) {
        store.getDatabase().prepare("UPDATE processes SET status = 'running', error = NULL, end_time = NULL").run();
        hydratedTurns = 0;
        for (const method of Object.keys(reads)) delete reads[method];
        let timerDelay;
        const started = performance.now();
        const timer = new Promise(resolve => setTimeout(() => {
            timerDelay = performance.now() - started;
            resolve();
        }, 0));
        const result = await sweepOrphanedRunningProcesses(store);
        const elapsedMs = performance.now() - started;
        await timer;
        assert.deepEqual(result, { finalized: candidates, revived: 0, failedIds: ['chat-0', 'chat-1', 'chat-2', 'chat-3'] });
        for (let index = 0; index < candidates; index++) {
            const process = await store.getProcessInfo(`chat-${index}`);
            assert.equal(process.status, 'failed');
            assert.equal(process.error, 'Process orphaned by server restart');
        }
        samples.push({ elapsedMs: +elapsedMs.toFixed(2), timerDelayMs: +timerDelay.toFixed(2), hydratedTurns, reads: { ...reads } });
    }
    const median = [...samples].sort((a, b) => a.elapsedMs - b.elapsedMs)[Math.floor(samples.length / 2)];
    console.log(JSON.stringify({
        node: process.version, platform: `${process.platform}-${process.arch}`,
        fixture: { candidates, workspaces: 2, turnsPerChat, contentBytes },
        medianMs: median.elapsedMs, samples,
    }, null, 2));
} finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
}
