import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore } from '../src/sqlite-process-store';
import type { TimelineItem } from '../src/ai/process-interfaces';
import { deserializeProcess, serializeProcess } from '../src/ai/process-serialization';

const directories: string[] = [];

afterEach(async () => {
    await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

describe('provider compaction and goal-check timeline items', () => {
    it('survive streaming upserts, the final turn, reopening and JSON serialization', async () => {
        const directory = path.resolve('.test-artifacts', `compaction-${randomUUID()}`);
        directories.push(directory);
        await fs.mkdir(directory, { recursive: true });
        const open = () => new SqliteProcessStore({ dbPath: path.join(directory, 'processes.db') });
        let store = open();
        const timestamp = new Date('2026-01-01T00:00:00.000Z');
        const timeline: TimelineItem[] = [
            { type: 'content', content: 'working', timestamp },
            { type: 'compaction', timestamp, compaction: {
                id: 'a1', phase: 'completed', trigger: 'threshold', execution: 'background', tokensBefore: 160000, tokensAfter: 40000,
            } },
            { type: 'goal-check', timestamp, goalCheck: { id: 'goal-1', round: 1, phase: 'not_met', reason: 'lint fails' } },
        ];
        try {
            await store.addProcess({ id: 'p', type: 'chat', status: 'running',
                startTime: timestamp, promptPreview: '', metadata: { workspaceId: 'owner' } });
            await store.appendConversationTurn('p', turnIndex => ({ role: 'user', content: 'go', timestamp, turnIndex, timeline: [] }));
            await store.upsertStreamingTurn('p', 'working', true, timeline);
            expect((await store.getProcess('p'))!.conversationTurns![1].timeline).toEqual(timeline);
            await store.appendConversationTurn('p', turnIndex => ({
                role: 'assistant', content: 'working', timestamp, turnIndex, timeline,
            }), { filterStreaming: true });
            store.close();
            store = open();
            const process = (await store.getProcess('p'))!;
            expect(process.conversationTurns![1].timeline).toEqual(timeline);
            const roundTrip = deserializeProcess(JSON.parse(JSON.stringify(serializeProcess(process))));
            expect(roundTrip.conversationTurns![1].timeline).toEqual(timeline);
        } finally {
            store.close();
        }
    });
});
