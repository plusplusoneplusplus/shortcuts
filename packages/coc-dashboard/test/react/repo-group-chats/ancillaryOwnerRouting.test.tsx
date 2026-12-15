/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { WorkspaceOwnerContext } from '../../../src/react/repos/workspaceOwnerContext';
import { useSourceCanvasContent } from '../../../src/react/features/chat/source-canvas/useSourceCanvasContent';
import { useSourceCanvasTree } from '../../../src/react/features/chat/source-canvas/useSourceCanvasTree';
import { useQuickAskSidenotes } from '../../../src/react/features/chat/quick-ask/useQuickAskSidenotes';
import { getCocClientFor, resetSpaCocClientForTests } from '../../../src/react/api/cocClient';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../src/react/repos/cloneRegistry';
import { openChatPopOut } from '../../../src/react/features/chat/hooks/useChatWindowActions';
import { parsePopOutActivityRoute } from '../../../src/react/layout/PopOutChatShell';

const appState = vi.hoisted(() => ({ workspaces: [{ id: 'member', rootPath: '/other-root' }] }));
vi.mock('../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: appState }),
}));
vi.mock('../../../src/react/contexts/ReposContext', () => ({ useReposOptional: () => null }));
vi.mock('../../../src/react/hooks/feature-flags/useQuickAskSidenotesEnabled', () => ({
    useQuickAskSidenotesEnabled: () => true,
}));
const owner = { workspaceId: 'member', selectionId: 'remote:server-a:member', baseUrl: 'https://owner.test', rootPath: '/owner-root' };
function wrapper({ children }: { children: ReactNode }) {
    return <WorkspaceOwnerContext.Provider value={owner}>{children}</WorkspaceOwnerContext.Provider>;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); resetCloneRegistryForTests(); resetSpaCocClientForTests(); });

describe('member ancillary reads', () => {
    it('opens an owner-qualified popup without changing its raw process id or endpoint', () => {
        const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
        const mark = vi.fn();
        const stateKey = `${owner.selectionId}|chat`;
        openChatPopOut({
            taskId: 'chat', workspaceId: owner.workspaceId, sourceSelectionId: owner.selectionId,
            sourceBaseUrl: owner.baseUrl, stateKey, markPoppedOut: mark,
        });
        const url = new URL(String(open.mock.calls[0][0]));
        expect(url.searchParams.get('ownerKey')).toBe(stateKey);
        expect(url.searchParams.get('cloneBaseUrl')).toBe(owner.baseUrl);
        expect(mark).toHaveBeenCalledWith(stateKey);
        expect(parsePopOutActivityRoute(url.hash, url.search)).toMatchObject({
            taskId: 'chat', workspaceId: owner.workspaceId, sourceSelectionId: owner.selectionId, ownerKey: stateKey,
        });
    });
    it('resolves files against the exact member root and reads on its owner without a member registry entry', async () => {
        registerCloneBaseUrls([{ workspaceId: 'member', serverId: 'other', baseUrl: 'https://wrong.test' }]);
        const read = vi.spyOn(getCocClientFor(owner.baseUrl), 'request').mockResolvedValue({ content: 'owner content' } as never);
        const wrong = vi.spyOn(getCocClientFor('https://wrong.test'), 'request');
        const { result } = renderHook(() => useSourceCanvasContent({ fullPath: 'file.ts', wsId: 'member' }), { wrapper });
        await waitFor(() => expect(result.current.status).toBe('success'));
        expect(read).toHaveBeenCalledWith('/workspaces/member/files/preview', { query: { path: '/owner-root/file.ts', lines: 0 } });
        expect(wrong).not.toHaveBeenCalled();
    });
    it('routes source tree and lazy children through the same concrete owner', async () => {
        // The tree is a FileService ListFiles call on the owner's server.
        const calls: Array<{ url: string; body: string }> = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            calls.push({ url: String(input), body: new TextDecoder().decode(init?.body as Uint8Array) });
            return new Response(JSON.stringify({ files: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        });
        const { result } = renderHook(() => useSourceCanvasTree({ fullPath: '/owner-root', wsId: 'member', kind: 'dir' }), { wrapper });
        await waitFor(() => expect(result.current.status).toBe('success'));
        expect(calls[0].url).toBe('https://owner.test/rpc/coc.v1.FileService/ListFiles');
        expect(JSON.parse(calls[0].body).root).toEqual({ kind: 'ROOT_KIND_REPO', id: 'member' });
    });
    it('hydrates quick-ask side notes on the owner with raw wire workspace identity', async () => {
        const calls: Array<{ url: string; body: string }> = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            calls.push({ url: String(input), body: new TextDecoder().decode(init?.body as Uint8Array) });
            return new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        });
        renderHook(() => useQuickAskSidenotes('chat', 'member'), { wrapper });
        await waitFor(() => expect(calls).toHaveLength(1));
        expect(calls[0].url).toBe('https://owner.test/rpc/coc.v1.ChatService/ListMessages');
        expect(JSON.parse(calls[0].body)).toEqual({ chatId: 'chat', workspaceId: 'member', sideNotesOnly: true });
    });
});
