import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordDocumentId } from '@plusplusoneplusplus/coc-api';
import { ArtifactCard } from '../../../src/react/shared/ArtifactCard';
import { CocClient } from '../../../src/react/api/coc-client';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../src/react/repos/cloneRegistry';
import { WorkspaceOwnerContext } from '../../../src/react/repos/workspaceOwnerContext';
import { HOVER_CLOSE_MS, HOVER_OPEN_MS } from '../../../src/react/shared/link-chips/PrHoverCard';

const shot = { artifactId: 'shot-1', title: 'Screenshot', kind: 'image', revision: 1 };
const onOpen = vi.fn();
const calls: { url: string; body: { path: string } }[] = [];
const response = (content = 'aW1hZ2U=', mimeType = 'image/png') => new Response(JSON.stringify({
    file: { name: 'Screenshot', document: { format: 'image', mimeType } }, content,
}), { headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
    onOpen.mockReset();
    resetCloneRegistryForTests();
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push({ url: String(input), body: init?.body ? JSON.parse(await new Response(init.body).text()) : {} });
        return response();
    }));
    // jsdom lacks PointerEvent's pointerType.
    class Pointer extends MouseEvent {
        pointerType: string;
        constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerType = init.pointerType ?? 'mouse'; }
    }
    vi.stubGlobal('PointerEvent', Pointer);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        top: 100, bottom: 150, left: 40, right: 360, width: 320, height: 50, x: 40, y: 100, toJSON: () => ({}),
    });
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetCloneRegistryForTests();
});

const card = () => screen.getByTestId('artifact-card');
const preview = () => screen.queryByTestId('image-artifact-preview');
async function tick(ms = HOVER_OPEN_MS) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
function show(workspaceId = 'sandbox-local') {
    return render(<ArtifactCard artifact={shot} workspaceId={workspaceId} onOpen={onOpen} />);
}
async function hover() {
    fireEvent.pointerEnter(card(), { pointerType: 'mouse' });
    await tick();
}

describe('image artifact card previews', () => {
    it('loads only on hover, reports loading until decoded, and keeps Open', async () => {
        show();
        expect(calls).toEqual([]);
        fireEvent.pointerEnter(card(), { pointerType: 'mouse' });
        await tick(HOVER_OPEN_MS - 1);
        expect(calls).toEqual([]);
        await tick(1);
        expect(calls).toEqual([{ url: '/rpc/coc.v1.FileService/GetFile', body: expect.objectContaining({ path: recordDocumentId('sandbox-local', 'shot-1') }) }]);
        expect(screen.getByRole('status')).toHaveTextContent('Loading preview');
        const img = preview()!.querySelector('img')!;
        expect(img).not.toBeVisible();
        fireEvent.load(img);
        expect(img).toBeVisible();
        expect(img).toHaveAttribute('alt', 'Screenshot');
        expect(screen.queryByRole('status')).toBeNull();
        fireEvent.click(card());
        expect(onOpen).toHaveBeenCalledWith(shot);
        expect(preview()).toBeNull();
    });

    it('keeps the portal open while hovered, then dismisses on leave', async () => {
        show();
        await hover();
        fireEvent.pointerLeave(card());
        fireEvent.pointerEnter(preview()!);
        await tick(HOVER_CLOSE_MS);
        expect(preview()).not.toBeNull();
        fireEvent.pointerLeave(preview()!);
        await tick(HOVER_CLOSE_MS);
        expect(preview()).toBeNull();
    });

    it('offers the same preview on keyboard focus, with Escape and blur dismissal', async () => {
        show();
        fireEvent.focus(card());
        await tick(0);
        expect(card()).toHaveAttribute('aria-describedby', preview()!.id);
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(preview()).toBeNull();
        expect(card()).not.toHaveAttribute('aria-describedby');
        fireEvent.blur(card());
        fireEvent.focus(card());
        await tick(0);
        fireEvent.blur(card());
        await tick(HOVER_CLOSE_MS);
        expect(preview()).toBeNull();
    });

    it('cancels a pending hover on Escape or leave and cleans timers on unmount', async () => {
        const { unmount } = show();
        fireEvent.pointerEnter(card());
        fireEvent.keyDown(window, { key: 'Escape' });
        await tick();
        expect(preview()).toBeNull();
        fireEvent.pointerEnter(card());
        fireEvent.pointerLeave(card());
        await tick();
        expect(preview()).toBeNull();
        fireEvent.pointerEnter(card());
        unmount();
        await tick();
        expect(calls).toEqual([]);
    });

    it('preserves touch activation without fetching a hover preview', async () => {
        show();
        fireEvent.pointerEnter(card(), { pointerType: 'touch' });
        fireEvent.pointerDown(card(), { pointerType: 'touch' });
        fireEvent.focus(card());
        fireEvent.click(card());
        await tick();
        expect(onOpen).toHaveBeenCalledWith(shot);
        expect(calls).toEqual([]);
        expect(preview()).toBeNull();
        fireEvent.blur(card());
        fireEvent.focus(card());
        await tick(0);
        expect(preview()).not.toBeNull();
    });

    it('does not preview non-images or images with no known workspace', async () => {
        const view = render(<ArtifactCard artifact={{ ...shot, kind: 'markdown' }} workspaceId="ws" onOpen={onOpen} />);
        fireEvent.pointerEnter(card());
        fireEvent.focus(card());
        await tick();
        expect(preview()).toBeNull();
        view.rerender(<ArtifactCard artifact={shot} onOpen={onOpen} />);
        fireEvent.pointerEnter(card());
        fireEvent.focus(card());
        await tick();
        expect(calls).toEqual([]);
    });

    it('makes an image card focusable even without an Open action', async () => {
        render(<ArtifactCard artifact={shot} workspaceId="ws" onOpen={null} />);
        expect(card()).toHaveAttribute('tabindex', '0');
        fireEvent.focus(card());
        await tick(0);
        expect(preview()).not.toBeNull();
    });

    it.each(['scroll', 'resize'])('dismisses on viewport %s', async event => {
        show();
        await hover();
        fireEvent(window, new Event(event));
        expect(preview()).toBeNull();
    });

    it('keeps a fixed, bounded preview above a card near a narrow viewport edge', async () => {
        vi.stubGlobal('innerWidth', 375);
        vi.stubGlobal('innerHeight', 667);
        vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({
            top: 580, bottom: 630, left: 300, right: 620, width: 320, height: 50, x: 300, y: 580, toJSON: () => ({}),
        });
        show();
        await hover();
        const style = preview()!.style;
        expect(parseFloat(style.left)).toBeGreaterThanOrEqual(8);
        expect(parseFloat(style.left) + parseFloat(style.width)).toBeLessThanOrEqual(367);
        expect(parseFloat(style.top)).toBeGreaterThanOrEqual(8);
        expect(parseFloat(style.top) + parseFloat(style.height)).toBeLessThan(580);
        expect(preview()).toHaveClass('fixed');
        expect(preview()!.querySelector('img')).toHaveClass('object-contain');
    });

    it.each(['request', 'decode', 'unsupported'])('shows an explicit %s error', async failure => {
        if (failure === 'request') vi.mocked(fetch).mockRejectedValue(new Error('Preview is offline'));
        if (failure === 'unsupported') vi.mocked(fetch).mockResolvedValue(response('bad', 'text/html'));
        show();
        await hover();
        if (failure === 'decode') fireEvent.error(preview()!.querySelector('img')!);
        expect(screen.getByRole('alert')).toHaveTextContent(
            failure === 'unsupported' ? 'Unsupported image type.' : failure === 'decode' ? 'Could not load preview.' : 'Preview is offline',
        );
        expect(preview()!.querySelector('img')).toBeNull();
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('ignores a late response from a different card or revision', async () => {
        let resolve!: (value: Response) => void;
        vi.mocked(fetch).mockReturnValueOnce(new Promise(done => { resolve = done; }));
        const view = show();
        await hover();
        view.rerender(<ArtifactCard artifact={{ ...shot, artifactId: 'shot-2', revision: 2 }} workspaceId="sandbox-local" onOpen={onOpen} />);
        expect(preview()).toBeNull();
        await hover();
        expect(preview()!.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,aW1hZ2U=');
        await act(async () => { resolve(response('c3RhbGU=')); });
        await tick(0);
        expect(preview()!.querySelector('img')).not.toHaveAttribute('src', 'data:image/png;base64,c3RhbGU=');
    });

    it('routes an unregistered sandbox workspace through its exact connected server', async () => {
        registerCloneBaseUrls([
            { workspaceId: 'project', serverId: 'arm', baseUrl: 'https://arm.test' },
            { workspaceId: 'sandbox-shared', serverId: 'other', baseUrl: 'https://other.test' },
        ]);
        show('remote:arm:sandbox-shared');
        await hover();
        expect(calls).toEqual([{ url: 'https://arm.test/rpc/coc.v1.FileService/GetFile', body: expect.objectContaining({ path: recordDocumentId('sandbox-shared', shot.artifactId) }) }]);
    });

    it('never falls back to local while a remote server is unresolved', async () => {
        show('remote:arm:sandbox-shared');
        await hover();
        expect(screen.getByTestId('canvas-remote-pending')).toBeInTheDocument();
        expect(calls.some(call => call.url.includes('FileService/GetFile'))).toBe(false);
        act(() => registerCloneBaseUrls([{ workspaceId: 'project', serverId: 'arm', baseUrl: 'https://arm.test' }]));
        await tick(0);
        expect(calls.filter(call => call.url.includes('FileService/GetFile'))).toEqual([
            { url: 'https://arm.test/rpc/coc.v1.FileService/GetFile', body: expect.objectContaining({ path: recordDocumentId('sandbox-shared', shot.artifactId) }) },
        ]);
    });

    it('uses the owner client and its authenticated fetch, not another clone with the same id', async () => {
        const ownerFetch = vi.fn(async (_input: string, _init?: RequestInit) => response());
        const client = new CocClient({ baseUrl: 'https://owner.test', fetch: ownerFetch });
        registerCloneBaseUrls([{ workspaceId: 'sandbox-shared', serverId: 'other', baseUrl: 'https://other.test' }]);
        render(<WorkspaceOwnerContext.Provider value={{
            workspaceId: 'sandbox-shared', selectionId: 'remote:owner:sandbox-shared', baseUrl: 'https://owner.test', client,
        }}><ArtifactCard artifact={shot} workspaceId="sandbox-shared" onOpen={onOpen} /></WorkspaceOwnerContext.Provider>);
        await hover();
        expect(ownerFetch).toHaveBeenCalledWith('https://owner.test/rpc/coc.v1.FileService/GetFile', expect.anything());
        expect(JSON.parse(await new Response(ownerFetch.mock.calls[0][1]?.body).text())).toMatchObject({
            path: recordDocumentId('sandbox-shared', shot.artifactId),
        });
        expect(calls).toEqual([]);
    });
});
