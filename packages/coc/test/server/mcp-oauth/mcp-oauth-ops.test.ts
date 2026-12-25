import { describe, expect, it, vi } from 'vitest';
import { completeSignIn, supportsMcpOauthStart } from '../../../src/server/mcp-oauth/mcp-oauth-ops';

const entry = { id: 'r', serverName: 's', serverUrl: 'https://s.example/mcp', status: 'completed' as const, createdAt: 1, updatedAt: 2, processId: 'chat', originalMessage: 'hello' };

describe('a sign-in that is done', () => {
    it('is told to its chat, whose message is sent again', async () => {
        const emitProcessEvent = vi.fn();
        const executeFollowUp = vi.fn(async () => {});
        expect(await completeSignIn({ store: { emitProcessEvent } as never, executeFollowUp }, entry)).toBe(true);
        expect(emitProcessEvent).toHaveBeenCalledWith('chat', { type: 'mcp-oauth-completed', mcpOAuth: { requestId: 'r', serverName: 's', serverUrl: 'https://s.example/mcp' } });
        expect(executeFollowUp).toHaveBeenCalledWith('chat', 'hello');
    });

    it('sends nothing without a message, or when that fails', async () => {
        const executeFollowUp = vi.fn(async () => { throw new Error('no'); });
        const store = { emitProcessEvent: () => { throw new Error('no page'); } } as never;
        expect(await completeSignIn({ store, executeFollowUp }, entry)).toBe(false);
        expect(await completeSignIn({ executeFollowUp }, { ...entry, originalMessage: undefined })).toBe(false);
        expect(executeFollowUp).toHaveBeenCalledTimes(1);
        expect(await completeSignIn({}, entry)).toBe(false);
    });
});

it('only Copilot signs in to MCP servers', () => {
    expect(supportsMcpOauthStart({ createClient: async () => ({}) } as never)).toBe(true);
    expect(supportsMcpOauthStart({ isAvailable: async () => ({ available: true }) } as never)).toBe(false);
});
