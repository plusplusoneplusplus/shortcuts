import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const getCanvas = vi.fn();
vi.mock('../../../../src/react/features/canvas/canvasRecords', async importOriginal => ({
    ...(await importOriginal<object>()),
    getCanvas: (...args: unknown[]) => getCanvas(...args),
}));

const downscaleImage = vi.fn();
vi.mock('../../../../src/react/features/projects-shell/downscaleImage', () => ({
    downscaleImage: (...args: unknown[]) => downscaleImage(...args),
}));

import { ArtifactThumbnail, clearThumbnailCacheForTests } from '../../../../src/react/features/projects-shell/ArtifactThumbnail';
import { loadImageThumbnail, imageThumbnailCacheSize } from '../../../../src/react/features/projects-shell/imageThumbnail';

function show(kind: string | undefined, content: string, revision?: number) {
    getCanvas.mockResolvedValue({ content, document: { format: kind ?? 'markdown' } });
    return render(<ArtifactThumbnail artifact={{ id: 'a1', title: 'A', kind, revision }} workspaceId="ws" width={84} height={54} fallback={<i data-testid="fb" />} />);
}

describe('ArtifactThumbnail', () => {
    // Thumbnails load once on screen; with no IntersectionObserver they load at once.
    beforeEach(() => { getCanvas.mockReset(); clearThumbnailCacheForTests(); vi.stubGlobal('IntersectionObserver', undefined); });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('renders a document\'s first lines', async () => {
        show('markdown', '# Plan\n\nHello');
        await waitFor(() => expect(screen.getByTestId('artifact-thumbnail-doc').querySelector('h1')?.textContent).toBe('Plan'));
        expect(getCanvas).toHaveBeenCalledWith(expect.anything(), 'ws', 'a1');
    });

    it('renders a page in a sandboxed frame without same-origin access', async () => {
        show('html', '<html><body>Hi</body></html>');
        const frame = await screen.findByTestId('artifact-thumbnail-page');
        expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
        expect(frame.getAttribute('srcdoc')).toContain('Content-Security-Policy');
    });

    it('renders an SVG as an image and code as its first lines', async () => {
        const { unmount } = show('svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
        expect((await screen.findByTestId('artifact-thumbnail-svg')).getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
        unmount(); clearThumbnailCacheForTests();
        show('code', Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'));
        expect((await screen.findByTestId('artifact-thumbnail-code')).textContent!.split('\n')).toHaveLength(14);
    });

    it('keeps the icon for kinds without a preview and when loading fails', async () => {
        show('excalidraw', '{}');
        await waitFor(() => expect(getCanvas).toHaveBeenCalled());
        expect(screen.getByTestId('fb')).toBeTruthy();
        getCanvas.mockReset(); clearThumbnailCacheForTests();
        getCanvas.mockRejectedValue(new Error('gone'));
        render(<ArtifactThumbnail artifact={{ id: 'b', title: 'B', kind: 'markdown' }} workspaceId="ws" width={84} height={54} fallback={<i data-testid="fb2" />} />);
        await waitFor(() => expect(getCanvas).toHaveBeenCalled());
        expect(screen.getByTestId('fb2')).toBeTruthy();
    });

    it('loads an artifact once per revision', async () => {
        const first = show('markdown', '# One', 1);
        await screen.findByTestId('artifact-thumbnail-doc');
        first.unmount();
        show('markdown', '# One', 1);
        await screen.findByTestId('artifact-thumbnail-doc');
        expect(getCanvas).toHaveBeenCalledTimes(1);
    });

    describe('images', () => {
        const fetchMock = vi.fn();
        const bytes = (type = 'image/png', headers: Record<string, string> = {}) =>
            new Response(new Blob(['x'], { type }), { status: 200, headers: { 'content-type': type, ...headers } });
        const showImage = (artifact: Partial<{ id: string; revision: number; source: { workspaceId: string; baseUrl?: string } }> = {}, kind = 'image') =>
            render(<ArtifactThumbnail artifact={{ id: 'img1', title: 'Shot', kind, revision: 1, ...artifact }} workspaceId="ws" width={84} height={54} fallback={<i data-testid="fb" />} />);

        beforeEach(() => {
            fetchMock.mockReset(); downscaleImage.mockReset();
            vi.stubGlobal('fetch', fetchMock);
            downscaleImage.mockResolvedValue('data:image/webp;base64,SMALL');
        });

        it('shows a downscaled copy, cropped from the top, from the thumbnail route', async () => {
            fetchMock.mockImplementation(async () => bytes());
            showImage();
            const img = await screen.findByTestId('artifact-thumbnail-image');
            expect(img.getAttribute('src')).toBe('data:image/webp;base64,SMALL');
            expect(img.className).toContain('object-cover');
            expect(img.className).toContain('object-top');
            expect(fetchMock.mock.calls[0][0]).toBe('/api/raw?root=artifact&id=ws&name=img1&thumb=1&rev=1');
            expect(getCanvas).not.toHaveBeenCalled();
        });

        it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])('draws %s', async type => {
            fetchMock.mockImplementation(async () => bytes(type));
            showImage();
            await screen.findByTestId('artifact-thumbnail-image');
            expect(downscaleImage).toHaveBeenCalledTimes(1);
        });

        it('keeps the icon, without downloading, for a thumbnail the server calls too large', async () => {
            fetchMock.mockResolvedValue(new Response('', { status: 413 }));
            showImage();
            await waitFor(() => expect(fetchMock).toHaveBeenCalled());
            expect(screen.getByTestId('fb')).toBeTruthy();
            expect(downscaleImage).not.toHaveBeenCalled();
        });

        it('keeps the icon for an image whose announced size is over 2 MB', async () => {
            fetchMock.mockResolvedValue(bytes('image/png', { 'content-length': String(2 * 1024 * 1024 + 1) }));
            showImage();
            await waitFor(() => expect(fetchMock).toHaveBeenCalled());
            expect(screen.getByTestId('fb')).toBeTruthy();
            expect(downscaleImage).not.toHaveBeenCalled();
        });

        it('keeps the icon when loading or decoding fails', async () => {
            fetchMock.mockRejectedValue(new Error('offline'));
            const first = showImage();
            await waitFor(() => expect(fetchMock).toHaveBeenCalled());
            expect(screen.getByTestId('fb')).toBeTruthy();
            first.unmount();
            fetchMock.mockImplementation(async () => bytes());
            downscaleImage.mockRejectedValue(new Error('bad image'));
            showImage({ id: 'img2' });
            await waitFor(() => expect(downscaleImage).toHaveBeenCalled());
            expect(screen.getByTestId('fb')).toBeTruthy();
            expect(screen.queryByTestId('artifact-thumbnail-image')).toBeNull();
        });

        it('loads from the artifact\'s own server', async () => {
            fetchMock.mockImplementation(async () => bytes());
            showImage({ source: { workspaceId: 'remote-ws', baseUrl: 'http://other:4000/' } });
            await screen.findByTestId('artifact-thumbnail-image');
            expect(fetchMock.mock.calls[0][0]).toBe('http://other:4000/api/raw?root=artifact&id=remote-ws&name=img1&thumb=1&rev=1');
        });

        it('loads once per revision and replaces the thumbnail when the revision changes', async () => {
            fetchMock.mockImplementation(async () => bytes());
            const view = showImage();
            await screen.findByTestId('artifact-thumbnail-image');
            view.unmount();
            const again = showImage();
            await screen.findByTestId('artifact-thumbnail-image');
            expect(fetchMock).toHaveBeenCalledTimes(1);
            downscaleImage.mockResolvedValue('data:image/webp;base64,NEWER');
            again.rerender(<ArtifactThumbnail artifact={{ id: 'img1', title: 'Shot', kind: 'image', revision: 2 }} workspaceId="ws" width={84} height={54} fallback={<i data-testid="fb" />} />);
            await waitFor(() => expect(screen.getByTestId('artifact-thumbnail-image').getAttribute('src')).toBe('data:image/webp;base64,NEWER'));
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        it('keeps a bounded number of thumbnails', async () => {
            fetchMock.mockImplementation(async () => bytes());
            for (let i = 0; i < 130; i++) await loadImageThumbnail({ id: `a${i}`, title: '', kind: 'image', revision: 1 }, 'ws');
            expect(imageThumbnailCacheSize()).toBeLessThanOrEqual(100);
        });
    });
});
