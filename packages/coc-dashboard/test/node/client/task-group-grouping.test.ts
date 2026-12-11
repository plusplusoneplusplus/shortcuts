import { describe, it, expect } from 'vitest';
import {
    getTaskGroupRef,
    getTaskGroupIdForType,
    getTaskTimestamp,
    getTaskEndTimestamp,
} from '../../../src/react/features/chat/task-group-grouping';
import { getRalphSessionId } from '../../../src/react/features/chat/ralph-session-grouping';
import { TASK_GROUP_DESCRIPTORS, getTaskGroupDescriptor } from '../../../src/react/features/chat/task-group-descriptors';

describe('task-group-grouping engine', () => {
    it('reads the generic tag from live tasks and history items', () => {
        const live = { payload: { context: { taskGroup: { groupId: 'g1', groupType: 'ralph', role: 'iteration', workspaceId: 'ws' } } } };
        const history = { taskGroup: { groupId: 'g2', groupType: 'ralph', role: 'iteration', workspaceId: 'ws' } };
        expect(getTaskGroupRef(live)?.groupId).toBe('g1');
        expect(getTaskGroupRef(history)?.groupId).toBe('g2');
        expect(getTaskGroupRef({})).toBeUndefined();
        expect(getTaskGroupRef({ taskGroup: { groupId: ' ', groupType: 'x' } })).toBeUndefined();
    });

    it('filters tag resolution by group type', () => {
        const task = { taskGroup: { groupId: 'g1', groupType: 'ralph' } };
        expect(getTaskGroupIdForType(task, 'ralph')).toBe('g1');
        expect(getTaskGroupIdForType(task, 'dream')).toBeUndefined();
    });

    it('timestamp helpers follow the activity and end chains', () => {
        const task = {
            lastActivityAt: 5_000,
            endTime: 4_000,
            completedAt: 3_000,
            startedAt: 2_000,
            startTime: 1_000,
            createdAt: 500,
        };
        expect(getTaskTimestamp(task)).toBe(5_000);
        expect(getTaskEndTimestamp(task)).toBe(4_000);
        expect(getTaskTimestamp({})).toBe(0);
    });

    it('resolves Ralph session IDs from the generic tag as a fallback', () => {
        expect(getRalphSessionId({
            payload: { context: { taskGroup: { groupId: 'session-9', groupType: 'ralph', role: 'iteration', workspaceId: 'ws' } } },
        })).toBe('session-9');
        // Legacy context still wins when present.
        expect(getRalphSessionId({
            payload: { context: { ralph: { sessionId: 'session-ctx' }, taskGroup: { groupId: 'session-tag', groupType: 'ralph' } } },
        })).toBe('session-ctx');
    });
});

describe('task-group descriptors', () => {
    it('registers the built-in types with stable pin types', () => {
        expect(Object.keys(TASK_GROUP_DESCRIPTORS).sort()).toEqual(['dream', 'ralph']);
        expect(getTaskGroupDescriptor('ralph')!.pinType).toBe('ralph-session');
    });

    it('dreams stay linkage-only (not groupable in the chat list)', () => {
        expect(getTaskGroupDescriptor('dream')!.groupable).toBe(false);
    });

    it('descriptor matching resolves group IDs from tags and legacy contexts', () => {
        const descriptor = getTaskGroupDescriptor('ralph')!;
        expect(descriptor.matchesTask({
            payload: { context: { taskGroup: { groupId: 'r1', groupType: 'ralph' } } },
        })).toBe('r1');
        expect(descriptor.matchesTask({
            payload: { context: { ralph: { sessionId: 'r2' } } },
        })).toBe('r2');
        expect(descriptor.matchesTask({})).toBeUndefined();
    });
});
