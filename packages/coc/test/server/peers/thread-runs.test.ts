/** `thread.run`: which stored changes of a sandbox chat tell a run, and what the project's server does with one it can't place. */

import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { DocumentCollection } from '@plusplusoneplusplus/coc-native';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PeerHandler } from '../../../src/server/peers/peer-channel';
import { registerThreadRuns, startThreadRuns, THREAD_RUN, type ThreadRunPayload } from '../../../src/server/peers/thread-runs';
import type { EndedRun } from '../../../src/server/sandboxes/remote-project-chats';

describe('thread.run', () => {
    let store: SqliteProcessStore;
    let told: Array<[project: string, EndedRun]>;
    let clock: number;

    beforeEach(async () => {
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        told = [];
        clock = Date.parse('2026-12-23T10:00:00Z');
        const record: SandboxInfo = {
            id: 's1', title: 'T', status: 'ready', workspaceId: 'sandbox-s1', rootPath: '/r', branch: 'b', repos: [], local: true,
            origin: { server: 'home-id', project: 'g1' }, createdAt: '', updatedAt: '',
        };
        new DocumentCollection<SandboxInfo>(store.getDatabase(), 'sandboxes').put('_server', 's1', record);
        for (const [id, workspaceId] of [['c1', 'sandbox-s1'], ['c2', 'ws-mine']]) {
            await store.addProcess({ id, type: 'chat', status: 'running', promptPreview: 'p', fullPrompt: 'p', startTime: new Date(clock), metadata: { type: 'chat', workspaceId } } as never);
        }
    });
    afterEach(() => store.close());

    const follow = (send = vi.fn(async () => 'id')) => startThreadRuns({ store, channel: { send }, local: (project, run) => { told.push([project, run]); } }).then(() => send);
    const end = (id: string, content: string, updates: object = {}) => store.appendConversationTurn(id,
        turnIndex => ({ role: 'assistant', content, timestamp: new Date(clock), turnIndex, timeline: [] }),
        { additionalUpdates: { status: 'completed', endTime: new Date(clock += 60_000), ...updates } });
    const replies = () => told.map(([project, { sandbox, result }]) => [project, sandbox.id, sandbox.chats?.[0].processId, result?.reply]);

    it('tells each run of this server\'s own sandbox chats as it ends, without the channel', async () => {
        const send = await follow();
        await end('c1', 'One');
        await end('c2', 'Not a sandbox chat');
        await store.updateProcess('c1', { customTitle: 'Renamed' });
        await store.updateProcess('c1', { status: 'running' });
        await end('c1', 'Two');
        await vi.waitFor(() => expect(replies()).toEqual([['g1', 's1', 'c1', 'One'], ['g1', 's1', 'c1', 'Two']]));
        expect(send).not.toHaveBeenCalled();
    });

    it('tells a run that asked a question once the question is answered', async () => {
        await follow();
        await end('c1', 'Which one?', { pendingAskUser: [{ batchId: 'b1', detached: true, questionId: 'q1', question: 'Which?' }] });
        expect(told).toEqual([]);
        await store.updateProcess('c1', { status: 'running', pendingAskUser: [] } as never);
        await vi.waitFor(() => expect(replies()).toEqual([['g1', 's1', 'c1', 'Which one?']]));
    });

    it('tells a stopped run once, with its last end', async () => {
        await follow();
        await store.updateProcess('c1', { status: 'cancelled', endTime: new Date(clock) });
        await end('c1', 'Half a', { status: 'cancelled' });
        await store.updateProcess('c1', { status: 'running' });
        await vi.waitFor(() => expect(told.map(([, run]) => run.sandbox.chats?.[0].endTime)).toEqual([new Date(clock).toISOString()]));
    });

    it('tells a run again at the chat\'s next change when it could not be told', async () => {
        await store.updateProcess('c1', { status: 'running' });
        let full = true;
        let attempts = 0;
        await startThreadRuns({ store, local: (project, run) => {
            attempts++;
            if (full) throw new Error('disk full');
            told.push([project, run]);
        } });
        await end('c1', 'One');
        await vi.waitFor(() => expect(attempts).toBe(1));
        full = false;
        await store.updateProcess('c1', { status: 'running' });
        await vi.waitFor(() => expect(replies()).toEqual([['g1', 's1', 'c1', 'One']]));
    });

    it('keeps the event queued on its server while the thread is still starting here', () => {
        let handler!: PeerHandler;
        const runEnded = vi.fn(() => false);
        registerThreadRuns({ channel: { on: (type, handle) => { expect(type).toBe(THREAD_RUN); handler = handle as PeerHandler; } }, runEnded });
        const payload = { project: 'g1', sandbox: { id: 's1' } } as ThreadRunPayload;
        const event = { id: 'e1', type: THREAD_RUN, payload, from: 'host-id', createdAt: '' };
        expect(() => handler(event)).toThrow('still starting');
        expect(runEnded).toHaveBeenCalledWith('g1', { sandbox: { id: 's1' } }, 'host-id');
        runEnded.mockReturnValue(true);
        expect(handler(event)).toBeUndefined();
    });
});
