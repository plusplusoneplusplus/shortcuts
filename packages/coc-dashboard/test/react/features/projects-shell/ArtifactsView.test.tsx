/**
 * Tests for the Projects look's Artifacts page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { FileSchema, type File } from '@plusplusoneplusplus/coc-api';
import { recordsClient } from '../../../helpers/canvas-rpc';

const list = vi.fn();
/** Connected servers' artifact lists, by base URL; a server missing here refuses. */
const remoteLists = new Map<string, () => Promise<File[]>>();
// Artifact lists are FileService ListFiles on each server's artifacts roots.
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => recordsClient({ listFiles: (req: unknown) => list(req) }),
    getCocClientFor: (baseUrl?: string) => baseUrl
        ? recordsClient({ listFiles: () => (remoteLists.get(baseUrl) ?? (() => Promise.reject(new Error('unreachable'))))() })
        : recordsClient({ listFiles: (req: unknown) => list(req) }),
}));
vi.mock('../../../../src/react/features/canvas/CanvasPanel', () => ({
    CanvasPanel: ({ workspaceId, canvasId, routingRef }: { workspaceId: string; canvasId: string; routingRef: string | null }) =>
        <div data-testid="canvas-panel-stub" data-routing={String(routingRef)}>{workspaceId}/{canvasId}</div>,
}));

import { parseShellRoute } from '../../../../src/react/features/projects-shell/projectsModel';
import { ArtifactsView, artifactType, filterArtifacts, loadAllArtifacts, projectSources, unreachableServers, GLOBAL_ARTIFACT_SOURCE } from '../../../../src/react/features/projects-shell/ArtifactsView';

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
const ofKind = (kind: string, language?: string) => artifact('k', 'x', { kind, language });

const project = { workspaceId: 'group-a', selectionId: 'group-a', name: 'Shop' };
// The same raw id as the local project, on a connected server.
const remote = { workspaceId: 'group-a', selectionId: 'remote:arm:group-a', name: 'Shop', baseUrl: 'http://arm:4000', serverLabel: 'ubuntu-arm' };

describe('ArtifactsView', () => {
    beforeEach(() => { list.mockReset(); remoteLists.clear(); });

    it('merges every source newest first and skips a source that fails', async () => {
        const all = await loadAllArtifacts([GLOBAL_ARTIFACT_SOURCE, project, { workspaceId: 'bad', selectionId: 'bad', name: 'Bad' }], async ({ workspaceId: ws }) => {
            if (ws === 'bad') throw new Error('500');
            return ws === 'group-a' ? [artifact('p', '2026-01-02T00:00:00Z')] : [artifact('g', '2026-01-03T00:00:00Z'), artifact('g2', '2026-01-01T00:00:00Z')];
        });
        expect(all.items.map(e => `${e.source.name}:${e.artifact.path}`)).toEqual(['No project:g', 'Shop:p', 'No project:g2']);
        expect(all.failedServers).toEqual([]);
    });

    it('names a connected server that fails or never answers, and keeps the rest', async () => {
        const slow = { ...remote, selectionId: 'remote:slow:group-a', baseUrl: 'http://slow:4000', serverLabel: 'mac-mini' };
        const all = await loadAllArtifacts([project, remote, slow], source => {
            if (source === remote) return Promise.reject(new Error('502'));
            if (source === slow) return new Promise(() => { /* never answers */ });
            return Promise.resolve([artifact('p', '2026-01-02T00:00:00Z')]);
        }, undefined, 20);
        expect(all.items.map(e => e.artifact.path)).toEqual(['p']);
        expect(all.failedServers).toEqual(['mac-mini', 'ubuntu-arm']);
    });

    it('sorts artifact kinds under the type chips', () => {
        expect(artifactType(ofKind('markdown'))).toBe('documents');
        expect(artifactType(ofKind('html'))).toBe('documents');
        expect(artifactType(ofKind('svg'))).toBe('images');
        expect(artifactType(ofKind('image'))).toBe('images');
        expect(artifactType(ofKind('code', 'svg'))).toBe('images');
        expect(artifactType(ofKind('excalidraw'))).toBe('drawings');
        expect(artifactType(ofKind('code', 'python'))).toBe('code');
    });

    it('turns projects into sources and names unreachable servers', () => {
        const projects = [
            { selectionId: 'group-a', workspaceId: 'group-a', name: 'Shop', kind: 'group' },
            { selectionId: 'remote:arm:group-a', workspaceId: 'group-a', name: 'Shop', kind: 'group', baseUrl: 'http://arm:4000', serverLabel: 'ubuntu-arm' },
            { selectionId: 'remote:mac:group-b', workspaceId: 'group-b', name: 'Lab', kind: 'group', baseUrl: 'http://mac:4000', serverLabel: 'mac-mini', offline: true },
        ] as const;
        expect(projectSources(projects as never).map(s => `${s.selectionId}@${s.serverLabel ?? 'local'}`)).toEqual(['group-a@local', 'remote:arm:group-a@ubuntu-arm']);
        expect(unreachableServers(projects as never, ['pi'])).toEqual(['mac-mini', 'pi']);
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
        expect(filterArtifacts(items, '', 'code').map(i => i.artifact.path)).toEqual(['b']);
        expect(filterArtifacts(items, '', 'documents').map(i => i.artifact.path)).toEqual(['a']);
        expect(filterArtifacts(items, 'release', 'code')).toHaveLength(0);
        expect(filterArtifacts([{ artifact: artifact('r', 'x'), source: remote }], 'ubuntu').map(i => i.artifact.path)).toEqual(['r']);
    });

    it('filters cards with the type chips', async () => {
        list.mockResolvedValue([
            artifact('doc', '2026-01-04T00:00:00Z'),
            artifact('img', '2026-01-03T00:00:00Z', { kind: 'image' }),
            artifact('draw', '2026-01-02T00:00:00Z', { kind: 'excalidraw' }),
            artifact('code', '2026-01-01T00:00:00Z', { kind: 'code', language: 'ts' }),
        ]);
        render(<ArtifactsView sources={[project]} />);
        await waitFor(() => expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(4));
        expect(screen.getByTestId('projects-artifacts-type-all').getAttribute('aria-pressed')).toBe('true');
        for (const [chip, title] of [['documents', 'T doc'], ['images', 'T img'], ['drawings', 'T draw'], ['code', 'T code']]) {
            fireEvent.click(screen.getByTestId(`projects-artifacts-type-${chip}`));
            expect(screen.getByTestId(`projects-artifacts-type-${chip}`).getAttribute('aria-pressed')).toBe('true');
            expect(screen.getAllByTestId('projects-artifacts-card').map(c => c.querySelector('span')?.textContent)).toEqual([title]);
        }
        list.mockResolvedValue([]);
    });

    it("lists a connected server's artifacts with its name and opens them on that server", async () => {
        list.mockResolvedValue([artifact('p', '2026-01-02T00:00:00Z')]);
        remoteLists.set('http://arm:4000', async () => [artifact('p', '2026-01-03T00:00:00Z', { title: 'Remote plan', processId: 'chat-r' })]);
        location.hash = '#artifacts';
        const sources = [project, remote];
        const { rerender } = render(<ArtifactsView sources={sources} />);
        await waitFor(() => expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(2));
        const [remoteCard, localCard] = screen.getAllByTestId('projects-artifacts-card');
        expect(remoteCard.querySelector('[data-testid="projects-artifacts-server"]')?.textContent).toBe('ubuntu-arm');
        expect(localCard.querySelector('[data-testid="projects-artifacts-server"]')).toBeNull();
        // Same raw workspace and artifact id on both: the link names the server.
        fireEvent.click(remoteCard);
        expect(location.hash).toBe('#artifacts/remote%3Aarm%3Agroup-a/p');
        rerender(<ArtifactsView sources={sources} open={parseOpen(location.hash)} />);
        expect(screen.getByTestId('canvas-panel-stub').getAttribute('data-routing')).toBe('remote:arm:group-a');
        expect(screen.getByTestId('canvas-panel-stub').textContent).toBe('group-a/p');
        expect(screen.getByTestId('projects-artifacts-viewer-server').textContent).toBe('ubuntu-arm');
        expect(screen.getByTestId('projects-artifacts-open-chat').getAttribute('href')).toBe('#repos/remote%3Aarm%3Agroup-a/chats/chat-r');
        // The local one stays on this page's server.
        fireEvent.click(screen.getAllByTestId('projects-artifacts-card')[1]);
        expect(location.hash).toBe('#artifacts/group-a/p');
        rerender(<ArtifactsView sources={sources} open={parseOpen(location.hash)} />);
        expect(screen.getByTestId('canvas-panel-stub').getAttribute('data-routing')).toBe('null');
    });

    it('shows the rest with one quiet line naming offline and unreadable servers', async () => {
        list.mockResolvedValue([artifact('p', '2026-01-02T00:00:00Z')]);
        // `remote` has no list: its server refuses.
        render(<ArtifactsView sources={[project, remote]} unreachable={['mac-mini']} />);
        await waitFor(() => expect(screen.getByTestId('projects-unreadable-servers').textContent).toBe('Could not read mac-mini, ubuntu-arm. Showing the rest.'));
        expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(1);
    });

    it('opens a remote artifact a link names before the list has it, on its server', async () => {
        list.mockResolvedValue([]);
        render(<ArtifactsView sources={[project]} open={{ selectionId: 'remote:arm:group-a', artifactId: 'p' }} />);
        expect(screen.getByTestId('canvas-panel-stub').textContent).toBe('group-a/p');
        expect(screen.getByTestId('canvas-panel-stub').getAttribute('data-routing')).toBe('remote:arm:group-a');
    });

    it('lists cards and opens one beside the list with a link to its chat', async () => {
        list.mockImplementation(async (req: { root: { id: string } }) => req.root.id === 'group-a' ? [artifact('p', '2026-01-02T00:00:00Z', { processId: 'chat-9' })] : []);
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
        render(<ArtifactsView sources={[GLOBAL_ARTIFACT_SOURCE, project]} open={{ selectionId: 'group-a', artifactId: 'p' }} />);
        expect(screen.getByTestId('canvas-panel-stub').textContent).toBe('group-a/p');
        expect(screen.getByTestId('projects-artifacts-viewer').textContent).toContain('Shop');
    });

    it('shows an empty state', async () => {
        list.mockResolvedValue([]);
        render(<ArtifactsView sources={[GLOBAL_ARTIFACT_SOURCE]} />);
        await waitFor(() => expect(screen.getByText(/No artifacts yet/)).toBeTruthy());
    });
});
