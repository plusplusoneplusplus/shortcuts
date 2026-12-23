import { describe, expect, it, vi } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createCache } from '../../../src/server/cache';
import { createGetConversationTool } from '../../../src/server/llm-tools/get-conversation-tool';
import { buildRemoteCloneKey, type WorkspaceDirectoryEntry } from '../../../src/server/servers/workspace-directory';
import { createWorkspaceDirectory } from '../../helpers/fetch-directory';
import { chatRpcOverRest } from '../../helpers/chat-rpc-over-rest';
import { listReposOverRest } from '../../helpers/workspaces-rpc-over-rest';

const invocation = { sessionId: 's', toolCallId: 'c', toolName: 'get_conversation', arguments: {} };
const turn = (turnIndex: number, role: 'user' | 'assistant', content: string) => ({
    role, content, timestamp: '2026-10-01T00:00:00.000Z', turnIndex, timeline: [],
});

function setup() {
    const process = {
        id: 'owner-chat', type: 'chat', status: 'running', promptPreview: 'Repair', title: 'Repair unified skills',
        startTime: '2026-10-01T00:00:00.000Z', metadata: { workspaceId: 'ws-1' },
        conversationTurns: [turn(0, 'user', 'start'), turn(1, 'assistant', 'real-provider checks passed')],
    };
    const store = { getProcess: vi.fn(), getConversationTurns: vi.fn(), getWorkspaces: vi.fn().mockResolvedValue([]) } as unknown as ProcessStore;
    const server = { id: 'ubuntu', label: 'ubuntu-arm', kind: 'ssh', effectiveUrl: 'http://localhost:51000', serverIdentity: 'id-a' };
    const fetchImpl = vi.fn(async (url: string | URL) => {
        const { pathname } = new URL(String(url));
        if (pathname === '/api/workspaces') return Response.json({ workspaces: [{ id: 'ws-1', name: 'Repo' }] });
        if (pathname === '/api/processes/owner-chat') return Response.json({ process });
        return new Response(JSON.stringify({ error: 'missing' }), { status: 404 });
    });
    const directory = createWorkspaceDirectory({
        store, remoteServers: { list: () => [server] as any },
        fetchImpl: listReposOverRest(chatRpcOverRest(fetchImpl as any) as typeof fetch),
        lastKnownCache: createCache<WorkspaceDirectoryEntry[]>({ namespace: 'get-conversation-remote-test', immutable: true }),
    });
    const { tool } = createGetConversationTool({ store, directory });
    const byThreadId = createGetConversationTool({
        store, workspaceId: 'group-1', directory,
        remoteThread: id => id === 'owner-chat' ? { serverId: 'ubuntu', workspaceId: 'ws-1' } : undefined,
    }).tool;
    return { store, server, tool, byThreadId, fetchImpl };
}

describe('get_conversation on a remote host', () => {
    it('reads the latest turns of a sibling chat on another host without touching the local store', async () => {
        const { tool, store } = setup();
        const result: any = await tool.handler({ processId: 'owner-chat', workspaceId: buildRemoteCloneKey('ubuntu', 'ws-1') }, invocation);
        expect(result).toMatchObject({ processId: 'owner-chat', title: 'Repair unified skills', status: 'running', totalTurns: 2 });
        expect(result.transcript).toContain('real-provider checks passed');
        expect(store.getProcess).not.toHaveBeenCalled();
        expect(store.getConversationTurns).not.toHaveBeenCalled();
    });

    it('finds a project sibling thread on another host by its chat id alone', async () => {
        const { byThreadId, store } = setup();
        (store.getProcess as any).mockResolvedValue(undefined);
        const result: any = await byThreadId.handler({ processId: 'owner-chat' }, invocation);
        expect(result.transcript).toContain('real-provider checks passed');
    });

    it('reports an unavailable host without local fallback or endpoint details', async () => {
        const { tool, server, store } = setup();
        server.effectiveUrl = '';
        const result: any = await tool.handler({ processId: 'owner-chat', workspaceId: buildRemoteCloneKey('ubuntu', 'ws-1') }, invocation);
        expect(result.transcript).toBe('');
        expect(result.note).toMatch(/unavailable/);
        expect(store.getProcess).not.toHaveBeenCalled();
    });

    it('reports a missing remote chat', async () => {
        const { tool } = setup();
        const result: any = await tool.handler({ processId: 'nope', workspaceId: buildRemoteCloneKey('ubuntu', 'ws-1') }, invocation);
        expect(result.note).toMatch(/not found/);
    });
});
