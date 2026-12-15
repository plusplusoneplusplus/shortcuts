import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { GetBadgeCountsRequestSchema } from '@plusplusoneplusplus/coc-api';
import { createChatListMethods, MAX_BADGE_SCOPES } from '../../src/server/rpc/chat-list-service';
import { countRalphAwaitingInput } from '../../src/server/rpc/ralph-rpc';
import { RalphSessionStore } from '../../src/server/ralph/ralph-session-store';
import type { ChatListOps } from '../../src/server/processes/chat-list-ops';

const ops = (unseen: Record<string, number>) => ({ unseenCount: (id: string) => unseen[id] ?? 0, seenMap: () => ({}) }) as unknown as ChatListOps;
const req = (scopeIds: string[]) => create(GetBadgeCountsRequestSchema, { scopeIds });
const call = (methods: ReturnType<typeof createChatListMethods>, ids: string[]) =>
    (methods.getBadgeCounts as (r: ReturnType<typeof req>) => Promise<{ counts: Record<string, { unreadCount: number; ralphAwaitingInput: number }> }>)(req(ids));

describe('ProjectService.GetBadgeCounts', () => {
    it('answers unread and Ralph counts for every requested scope in one call', async () => {
        const ralph: Record<string, number> = { b: 2 };
        const methods = createChatListMethods(ops({ a: 3, b: 1 }), async id => ralph[id] ?? 0);
        const { counts } = await call(methods, ['a', 'b', 'unknown', 'a']);
        expect(Object.keys(counts).sort()).toEqual(['a', 'b', 'unknown']);
        expect(counts.a).toMatchObject({ unreadCount: 3, ralphAwaitingInput: 0 });
        expect(counts.b).toMatchObject({ unreadCount: 1, ralphAwaitingInput: 2 });
        expect(counts.unknown).toMatchObject({ unreadCount: 0, ralphAwaitingInput: 0 });
    });

    it('counts a failing Ralph read as 0 instead of failing the batch', async () => {
        const methods = createChatListMethods(ops({ a: 1 }), async () => { throw new Error('disk'); });
        const { counts } = await call(methods, ['a']);
        expect(counts.a).toMatchObject({ unreadCount: 1, ralphAwaitingInput: 0 });
    });

    it('rejects more than the scope limit', async () => {
        const methods = createChatListMethods(ops({}));
        const ids = Array.from({ length: MAX_BADGE_SCOPES + 1 }, (_, i) => `s${i}`);
        await expect(call(methods, ids)).rejects.toSatisfy((e: unknown) => e instanceof ConnectError && e.code === Code.InvalidArgument);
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
