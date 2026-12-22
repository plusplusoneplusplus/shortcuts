/**
 * Unit tests for the chat-target helpers shared by the Teams and WhatsApp connectors.
 */

import { describe, it, expect, vi } from 'vitest';
import { onTaskTerminal, resolveChatWorkspace } from '../../../src/server/messaging/chat-target';
import { GLOBAL_WORKSPACE_ID } from '../../../src/server/workspaces/global-workspace';

describe('resolveChatWorkspace', () => {
    const global = { id: GLOBAL_WORKSPACE_ID, name: 'Global' };
    const workspaces = [{ id: 'ws-a', name: 'Alpha' }, global];

    it('uses the selected repo while it exists, else the Global workspace', () => {
        expect(resolveChatWorkspace(workspaces, 'ws-a')).toBe(workspaces[0]);
        expect(resolveChatWorkspace(workspaces, null)).toBe(global);
        expect(resolveChatWorkspace(workspaces, undefined)).toBe(global);
        expect(resolveChatWorkspace(workspaces, 'ws-removed')).toBe(global);
    });

    it('returns undefined when Global is missing and nothing valid is selected', () => {
        expect(resolveChatWorkspace([workspaces[0]], 'ws-removed')).toBeUndefined();
        expect(resolveChatWorkspace([], null)).toBeUndefined();
    });
});

describe('onTaskTerminal', () => {
    it('subscribes to every terminal event and unsubscribes the same listener', () => {
        const queue = { on: vi.fn(), off: vi.fn() };
        const listener = vi.fn();
        const unsubscribe = onTaskTerminal(queue, listener);
        const events = ['taskCompleted', 'taskFailed', 'taskCancelled'];
        expect(queue.on.mock.calls).toEqual(events.map(event => [event, listener]));
        expect(queue.off).not.toHaveBeenCalled();
        unsubscribe();
        expect(queue.off.mock.calls).toEqual(events.map(event => [event, listener]));
    });
});
