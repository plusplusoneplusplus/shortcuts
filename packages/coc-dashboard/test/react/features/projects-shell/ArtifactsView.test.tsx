/**
 * Tests for the Projects look's Artifacts page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { FileSchema, type File } from '@plusplusoneplusplus/coc-api';

const list = vi.fn();
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ artifacts: { list } }),
}));
vi.mock('../../../../src/react/features/canvas/CanvasPanel', () => ({
    CanvasPanel: ({ workspaceId, canvasId }: { workspaceId: string; canvasId: string }) => <div data-testid="canvas-panel-stub">{workspaceId}/{canvasId}</div>,
}));

import { parseShellRoute } from '../../../../src/react/features/projects-shell/projectsModel';
import { ArtifactsView, filterArtifacts, loadAllArtifacts, GLOBAL_ARTIFACT_SOURCE } from '../../../../src/react/features/projects-shell/ArtifactsView';

function parseOpen(hash: string) {
    const route = parseShellRoute(hash);
    return route.kind === 'artifacts' ? route.open ?? null : null;
}

function artifact(id: string, updatedAt: string, extra: { title?: string; kind?: string; language?: string; processId?: string } = {}): File {
    const at = Date.parse(updatedAt);
    return create(FileSchema, {
        path: id, name: extra.title ?? `T ${id}`,
        ...(Number.isFinite(at) ? { updatedAt: timestampFromDate(new Date(at)) } : {}),
        document: { format: extra.kind ?? 'markdown', language: extra.language ?? '', chatId: extra.processId ?? '' },
    });
}

const project = { workspaceId: 'group-a', selectionId: 'group-a', name: 'Shop' };

describe('ArtifactsView', () => {
    beforeEach(() => list.mockReset());

    it('merges every source newest first and skips a source that fails', async () => {
        const all = await loadAllArtifacts([GLOBAL_ARTIFACT_SOURCE, project, { workspaceId: 'bad', selectionId: 'bad', name: 'Bad' }], async ws => {
            if (ws === 'bad') throw new Error('500');
            return ws === 'group-a' ? [artifact('p', '2026-01-02T00:00:00Z')] : [artifact('g', '2026-01-03T00:00:00Z'), artifact('g2', '2026-01-01T00:00:00Z')];
        });
        expect(all.map(e => `${e.source.name}:${e.artifact.path}`)).toEqual(['No project:g', 'Shop:p', 'No project:g2']);
    });

    it('filters by title, source and kind', () => {
        const items = [
            { artifact: artifact('a', 'x', { title: 'Release notes' }), source: project },
            { artifact: artifact('b', 'x', { title: 'Script', kind: 'code', language: 'python' }), source: GLOBAL_ARTIFACT_SOURCE },
        ];
        expect(filterArtifacts(items, 'release').map(i => i.artifact.path)).toEqual(['a']);
        expect(filterArtifacts(items, 'shop').map(i => i.artifact.path)).toEqual(['a']);
        expect(filterArtifacts(items, 'PYTHON').map(i => i.artifact.path)).toEqual(['b']);
        expect(filterArtifacts(items, ' ')).toHaveLength(2);
    });

    it('lists cards and opens one beside the list with a link to its chat', async () => {
        list.mockImplementation(async (ws: string) => ws === 'group-a' ? [artifact('p', '2026-01-02T00:00:00Z', { processId: 'chat-9' })] : []);
        location.hash = '#artifacts';
        const sources = [GLOBAL_ARTIFACT_SOURCE, project];
        const { rerender } = render(<ArtifactsView sources={sources} />);
        await waitFor(() => expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(1));
        // Opening puts the artifact in the URL, so Back closes it.
        fireEvent.click(screen.getByTestId('projects-artifacts-card'));
        expect(location.hash).toBe('#artifacts/group-a/p');
        rerender(<ArtifactsView sources={sources} open={parseOpen(location.hash)} />);
        expect(screen.getByTestId('canvas-panel-stub').textContent).toBe('group-a/p');
        expect(screen.getByTestId('projects-artifacts-open-chat').getAttribute('href')).toBe('#repos/group-a/chats/chat-9');
        fireEvent.click(screen.getByTestId('projects-artifacts-back'));
        expect(location.hash).toBe('#artifacts');
        rerender(<ArtifactsView sources={sources} open={parseOpen(location.hash)} />);
        expect(screen.queryByTestId('projects-artifacts-viewer')).toBeNull();
    });

    it('opens the artifact a link or reload names, before the list has it', async () => {
        list.mockResolvedValue([]);
        render(<ArtifactsView sources={[GLOBAL_ARTIFACT_SOURCE, project]} open={{ workspaceId: 'group-a', artifactId: 'p' }} />);
        expect(screen.getByTestId('canvas-panel-stub').textContent).toBe('group-a/p');
        expect(screen.getByTestId('projects-artifacts-viewer').textContent).toContain('Shop');
    });

    it('shows an empty state', async () => {
        list.mockResolvedValue([]);
        render(<ArtifactsView sources={[GLOBAL_ARTIFACT_SOURCE]} />);
        await waitFor(() => expect(screen.getByText(/No artifacts yet/)).toBeTruthy());
    });
});
