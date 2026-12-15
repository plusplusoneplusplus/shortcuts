import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBadgeCounts } from '../../src/server/rpc/chat-list-service';
import { countRalphAwaitingInput } from '../../src/server/rpc/ralph-automations';
import { RalphSessionStore } from '../../src/server/ralph/ralph-session-store';
import type { ChatListOps } from '../../src/server/processes/chat-list-ops';

const ops = (unseen: Record<string, number>) => ({ unseenCount: (id: string) => unseen[id] ?? 0, seenMap: () => ({}) }) as unknown as ChatListOps;

describe('ListRepos badges (readBadgeCounts)', () => {
    it('answers unread and Ralph counts for every scope', async () => {
        const ralph: Record<string, number> = { b: 2 };
        const counts = await readBadgeCounts(ops({ a: 3, b: 1 }), async id => ralph[id] ?? 0, ['a', 'b', 'unknown']);
        expect(counts.get('a')).toEqual({ unreadCount: 3, ralphAwaitingInput: 0 });
        expect(counts.get('b')).toEqual({ unreadCount: 1, ralphAwaitingInput: 2 });
        expect(counts.get('unknown')).toEqual({ unreadCount: 0, ralphAwaitingInput: 0 });
    });

    it('counts a failing Ralph read as 0 instead of failing the batch', async () => {
        const counts = await readBadgeCounts(ops({ a: 1 }), async () => { throw new Error('disk'); }, ['a']);
        expect(counts.get('a')).toEqual({ unreadCount: 1, ralphAwaitingInput: 0 });
    });

    it('counts 0 unread without a chat list', async () => {
        expect((await readBadgeCounts(undefined, undefined, ['a'])).get('a')).toEqual({ unreadCount: 0, ralphAwaitingInput: 0 });
    });
});

describe('countRalphAwaitingInput', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-ralph-')); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('counts only sessions awaiting input', async () => {
        const store = new RalphSessionStore({ dataDir });
        await store.initSession('ws1', 'a', { originalGoal: 'a', maxIterations: 3 });
        await store.initSession('ws1', 'b', { originalGoal: 'b', maxIterations: 3, phase: 'awaiting-input' });
        expect(await countRalphAwaitingInput(dataDir, 'ws1')).toBe(1);
        expect(await countRalphAwaitingInput(dataDir, 'none')).toBe(0);
    });
});
