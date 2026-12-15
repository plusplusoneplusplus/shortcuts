import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const getCanvas = vi.fn();
vi.mock('../../../../src/react/features/canvas/canvasRecords', async importOriginal => ({
    ...(await importOriginal<object>()),
    getCanvas: (...args: unknown[]) => getCanvas(...args),
}));

import { ArtifactThumbnail, clearThumbnailCacheForTests } from '../../../../src/react/features/projects-shell/ArtifactThumbnail';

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
});
