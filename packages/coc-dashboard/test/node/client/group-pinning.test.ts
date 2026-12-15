import { describe, expect, it } from 'vitest';
import type { ProcessGroupPin } from '@plusplusoneplusplus/coc-shared/coc';
import {
    getGroupPinKey,
    mergePinnedEntries,
    partitionPinnedGroups,
    type PinnedGroupEntry,
} from '../../../src/react/features/chat/group-pinning';
import type { RalphSession } from '../../../src/react/features/chat/ralph-session-grouping';

function makeRalphSession(sessionId: string, overrides: Partial<RalphSession> = {}): RalphSession {
    return {
        kind: 'ralph-session',
        sessionId,
        title: 'Ralph Session',
        grillingProcess: undefined,
        iterations: [],
        latestTimestamp: Date.parse('2026-01-01T00:00:00.000Z'),
        hasUnseen: false,
        phase: 'complete',
        loopCount: 1,
        ...overrides,
    };
}

function pin(type: ProcessGroupPin['type'], groupId: string, pinnedAt: string): ProcessGroupPin {
    return { type, groupId, pinnedAt };
}

describe('group-pinning helpers', () => {
    it('keys group pins by type and group id', () => {
        expect(getGroupPinKey('ralph-session', 'same-id')).toBe('ralph-session:same-id');
        expect(getGroupPinKey('spawned-tree', 'same-id')).toBe('spawned-tree:same-id');
    });

    it('partitions pinned Ralph groups without matching same-id pins of another type', () => {
        const pinned = makeRalphSession('session-1');
        const unpinned = makeRalphSession('session-2');

        const result = partitionPinnedGroups([pinned, unpinned], [
            pin('spawned-tree', 'session-2', '2026-01-01T00:03:00.000Z'),
            pin('ralph-session', 'session-1', '2026-01-01T00:02:00.000Z'),
        ]);

        expect(result.pinnedGroups.map(group => group.sessionId)).toEqual(['session-1']);
        expect(result.pinnedGroups[0].groupPinnedAt).toBe('2026-01-01T00:02:00.000Z');
        expect(result.unpinnedGroups.map(group => group.sessionId)).toEqual(['session-2']);
    });

    it('sorts pinned groups newest first and removes them from the unpinned bucket', () => {
        const older = makeRalphSession('older-session');
        const newer = makeRalphSession('newer-session');
        const normal = makeRalphSession('normal-session');

        const result = partitionPinnedGroups([older, newer, normal], [
            pin('ralph-session', 'older-session', '2026-01-01T00:01:00.000Z'),
            pin('ralph-session', 'newer-session', '2026-01-01T00:03:00.000Z'),
        ]);

        expect(result.pinnedGroups.map(group => group.sessionId)).toEqual(['newer-session', 'older-session']);
        expect(result.unpinnedGroups.map(group => group.sessionId)).toEqual(['normal-session']);
    });

    it('interleaves pinned chats and pinned groups by pin time newest first', () => {
        const olderChat = { id: 'older-chat', pinnedAt: '2026-01-01T00:01:00.000Z' };
        const newerChat = { id: 'newer-chat', pinnedAt: '2026-01-01T00:03:00.000Z' };
        const group = {
            ...makeRalphSession('session-1'),
            groupPinnedAt: '2026-01-01T00:02:00.000Z',
        } satisfies PinnedGroupEntry<RalphSession>;

        const result = mergePinnedEntries([olderChat, newerChat], [group]);

        expect(result.map(entry => 'sessionId' in entry ? entry.sessionId : entry.id)).toEqual([
            'newer-chat',
            'session-1',
            'older-chat',
        ]);
    });
});
