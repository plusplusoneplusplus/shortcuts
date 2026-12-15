/**
 * Tests for the Threads panel's Artifacts strip.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ArtifactSummary } from '@plusplusoneplusplus/coc-shared/coc';

const list = vi.fn();
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ artifacts: { list } }),
}));

import { ArtifactStrip, artifactKindLabel, sortArtifacts, useArtifacts } from '../../../../src/react/features/projects-shell/ArtifactStrip';

function artifact(id: string, updatedAt: string, extra: Partial<ArtifactSummary> = {}): ArtifactSummary {
    return { id, workspaceId: 'ws', title: `T ${id}`, kind: 'markdown', revision: 1, createdAt: updatedAt, updatedAt, lastEditor: 'ai', ...extra } as ArtifactSummary;
}

function Probe({ ws, pid, refreshKey = '' }: { ws: string | null; pid?: string; refreshKey?: string }) {
    const items = useArtifacts(ws, pid, refreshKey);
    return <div data-testid="probe">{items === null ? 'null' : items.map(a => a.id).join(',')}</div>;
}

describe('ArtifactStrip', () => {
    beforeEach(() => list.mockReset());

    it('labels kinds, using the language for code', () => {
        expect(artifactKindLabel({ kind: 'markdown' })).toBe('Document');
        expect(artifactKindLabel({ kind: 'code', language: 'python' })).toBe('python');
        expect(artifactKindLabel({ kind: 'code', language: 'svg' })).toBe('Code');
        expect(artifactKindLabel({ kind: 'excalidraw' })).toBe('Drawing');
    });

    it('sorts newest first and keeps bad dates last', () => {
        const sorted = sortArtifacts([artifact('a', '2026-01-01T00:00:00Z'), artifact('b', 'bad'), artifact('c', '2026-02-01T00:00:00Z')]);
        expect(sorted.map(a => a.id)).toEqual(['c', 'a', 'b']);
    });

    it('renders nothing when empty and opens a card on click', () => {
        const { container, rerender } = render(<ArtifactStrip artifacts={[]} onOpen={() => {}} />);
        expect(container.innerHTML).toBe('');
        const onOpen = vi.fn();
        rerender(<ArtifactStrip artifacts={[artifact('a', '2026-01-01T00:00:00Z')]} onOpen={onOpen} />);
        expect(screen.getByText('Artifacts · 1')).toBeTruthy();
        fireEvent.click(screen.getByTestId('projects-panel-artifact-card'));
        expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
    });

    it('loads a chat\'s artifacts, skips without a workspace and reloads on a new key', async () => {
        list.mockResolvedValue([artifact('x', '2026-01-01T00:00:00Z')]);
        const { rerender } = render(<Probe ws={null} />);
        expect(screen.getByTestId('probe').textContent).toBe('null');
        expect(list).not.toHaveBeenCalled();
        rerender(<Probe ws="global-workspace-00" pid="chat-1" refreshKey="1" />);
        await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('x'));
        expect(list).toHaveBeenCalledWith('global-workspace-00', { processId: 'chat-1' });
        rerender(<Probe ws="global-workspace-00" pid="chat-1" refreshKey="2" />);
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    });

    it('drops the list when a reload is refused', async () => {
        list.mockResolvedValueOnce([artifact('x', '2026-01-01T00:00:00Z')]).mockRejectedValueOnce(new Error('404'));
        const { rerender } = render(<Probe ws="group-a" refreshKey="1" />);
        await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('x'));
        rerender(<Probe ws="group-a" refreshKey="2" />);
        await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('null'));
        expect(list).toHaveBeenCalledWith('group-a', undefined);
    });
});
