/**
 * Tests for the Threads panel's Artifacts strip.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { FileSchema, type File } from '@plusplusoneplusplus/coc-api';
import { recordsClient } from '../../../helpers/canvas-rpc';

const list = vi.fn();
// Artifact lists are FileService ListFiles on the workspace's artifacts root.
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => recordsClient({ listFiles: (req: unknown) => list(req) }),
}));

import { ArtifactStrip, artifactKindLabel, sortArtifacts, useArtifacts } from '../../../../src/react/features/projects-shell/ArtifactStrip';

function artifact(id: string, updatedAt: string, extra: { title?: string; kind?: string; language?: string; processId?: string } = {}): File {
    const at = Date.parse(updatedAt);
    return create(FileSchema, {
        path: id, name: extra.title ?? `T ${id}`,
        ...(Number.isFinite(at) ? { updatedAt: timestampFromDate(new Date(at)) } : {}),
        document: { format: extra.kind ?? 'markdown', language: extra.language ?? '', chatId: extra.processId ?? '' },
    });
}

function Probe({ ws, pid, refreshKey = '' }: { ws: string | null; pid?: string; refreshKey?: string }) {
    const items = useArtifacts(ws, pid, refreshKey);
    return <div data-testid="probe">{items === null ? 'null' : items.map(a => a.path).join(',')}</div>;
}

describe('ArtifactStrip', () => {
    beforeEach(() => list.mockReset());

    it('labels kinds, using the language for code', () => {
        expect(artifactKindLabel(artifact('k', '', { kind: 'markdown' }))).toBe('Document');
        expect(artifactKindLabel(artifact('k', '', { kind: 'code', language: 'python' }))).toBe('python');
        expect(artifactKindLabel(artifact('k', '', { kind: 'code', language: 'svg' }))).toBe('Code');
        expect(artifactKindLabel(artifact('k', '', { kind: 'excalidraw' }))).toBe('Drawing');
    });

    it('sorts newest first and keeps bad dates last', () => {
        const sorted = sortArtifacts([artifact('a', '2026-01-01T00:00:00Z'), artifact('b', 'bad'), artifact('c', '2026-02-01T00:00:00Z')]);
        expect(sorted.map(a => a.path)).toEqual(['c', 'a', 'b']);
    });

    it('renders nothing when empty and opens a card on click', () => {
        const { container, rerender } = render(<ArtifactStrip artifacts={[]} onOpen={() => {}} />);
        expect(container.innerHTML).toBe('');
        const onOpen = vi.fn();
        rerender(<ArtifactStrip artifacts={[artifact('a', '2026-01-01T00:00:00Z')]} onOpen={onOpen} />);
        expect(screen.getByText('Artifacts · 1')).toBeTruthy();
        fireEvent.click(screen.getByTestId('projects-panel-artifact-card'));
        expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ path: 'a' }));
    });

    it('loads a chat\'s artifacts, skips without a workspace and reloads on a new key', async () => {
        list.mockResolvedValue([artifact('x', '2026-01-01T00:00:00Z')]);
        const { rerender } = render(<Probe ws={null} />);
        expect(screen.getByTestId('probe').textContent).toBe('null');
        expect(list).not.toHaveBeenCalled();
        rerender(<Probe ws="global-workspace-00" pid="chat-1" refreshKey="1" />);
        await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('x'));
        expect(list).toHaveBeenCalledWith({ root: { kind: 'ROOT_KIND_ARTIFACTS', id: 'global-workspace-00', name: 'chat-1' } });
        rerender(<Probe ws="global-workspace-00" pid="chat-1" refreshKey="2" />);
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    });

    it('drops the list when a reload is refused', async () => {
        list.mockResolvedValueOnce([artifact('x', '2026-01-01T00:00:00Z')]).mockRejectedValueOnce(new Error('404'));
        const { rerender } = render(<Probe ws="group-a" refreshKey="1" />);
        await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('x'));
        rerender(<Probe ws="group-a" refreshKey="2" />);
        await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('null'));
        expect(list).toHaveBeenCalledWith({ root: { kind: 'ROOT_KIND_ARTIFACTS', id: 'group-a' } });
    });
});
