/**
 * Tests for the Projects look's Artifacts page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { FileSchema, SandboxState, type File, type SandboxThread } from '@plusplusoneplusplus/coc-api';
import { SandboxThreadSchema } from '@plusplusoneplusplus/coc-api';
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
const sandboxThreads = vi.fn<(groupId: string, baseUrl?: string) => Promise<SandboxThread[]>>();
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/repos/repoGroupService')>(),
    listSandboxThreads: (groupId: string, baseUrl?: string) => sandboxThreads(groupId, baseUrl),
}));
vi.mock('../../../../src/react/features/canvas/CanvasPanel', () => ({
    CanvasPanel: ({ workspaceId, canvasId, routingRef }: { workspaceId: string; canvasId: string; routingRef: string | null }) =>
        <div data-testid="canvas-panel-stub" data-routing={String(routingRef)}>{workspaceId}/{canvasId}</div>,
}));

import { parseShellRoute } from '../../../../src/react/features/projects-shell/projectsModel';
import { setRemoteServerStatuses, resetRemoteConnectionStoreForTests } from '../../../../src/react/features/remote-shell/remoteConnectionStatus';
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
            expect(screen.getAllByTestId('projects-artifacts-card').map(c => c.querySelector('.line-clamp-2')?.textContent)).toEqual([title]);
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

    it('shows the rest with one line for offline servers and one for servers that failed', async () => {
        list.mockResolvedValue([artifact('p', '2026-01-02T00:00:00Z')]);
        // `remote` has no list: its server is online but refuses.
        render(<ArtifactsView sources={[project, remote]} unreachable={['mac-mini']} />);
        await waitFor(() => expect(screen.getByTestId('projects-unreadable-servers').textContent).toBe('Could not read ubuntu-arm. Showing the rest.'));
        expect(screen.getByTestId('projects-offline-servers').textContent).toBe('mac-mini is offline. Showing the rest. Servers');
        expect(screen.getByTestId('projects-offline-servers-link').getAttribute('href')).toBe('#servers');
        expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(1);
    });

    it('does not read a server the registry reports offline, and names it as offline with its last check', async () => {
        const checked = Date.parse('2026-01-02T03:04:05Z');
        setRemoteServerStatuses([{ serverId: 'yt', label: 'yt-dt', status: 'failed', lastChecked: checked }]);
        try {
            const offline = { ...remote, selectionId: 'remote:yt:group-a', baseUrl: 'http://yt:4000', serverLabel: 'yt-dt' };
            const read = vi.fn(async () => [artifact('p', '2026-01-02T00:00:00Z')]);
            const all = await loadAllArtifacts([project, offline], read);
            expect(read).toHaveBeenCalledTimes(1);
            expect(all.offlineServers).toEqual(['yt-dt']);
            expect(all.failedServers).toEqual([]);

            list.mockResolvedValue([]);
            render(<ArtifactsView sources={[project, offline]} />);
            await waitFor(() => expect(screen.getByTestId('projects-offline-servers').textContent).toBe('yt-dt is offline. Showing the rest. Servers'));
            expect(screen.getByText('yt-dt').getAttribute('title')).toBe(`Last checked ${new Date(checked).toLocaleString()}`);
            expect(screen.queryByTestId('projects-unreadable-servers')).toBeNull();
        } finally {
            resetRemoteConnectionStoreForTests();
        }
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

    it('names the open artifact in the viewer bar, with its source beneath', async () => {
        list.mockImplementation(async (req: { root: { id: string } }) => req.root.id === 'group-a' ? [artifact('p', '2026-01-02T00:00:00Z', { title: 'Notes: three linked PRs' })] : []);
        render(<ArtifactsView sources={[GLOBAL_ARTIFACT_SOURCE, project]} open={{ selectionId: 'group-a', artifactId: 'p' }} />);
        await waitFor(() => expect(screen.getByTestId('projects-artifacts-viewer-name').textContent).toBe('Notes: three linked PRsShop'));
    });

    it('shows an empty state', async () => {
        list.mockResolvedValue([]);
        render(<ArtifactsView sources={[GLOBAL_ARTIFACT_SOURCE]} />);
        await waitFor(() => expect(screen.getByText(/No artifacts yet/)).toBeTruthy());
    });

    describe('sandbox threads', () => {
        const at = (iso: string) => timestampFromDate(new Date(iso));
        const shop = { workspaceId: 'group-a', selectionId: 'group-a', name: 'Shop', kind: 'group' } as const;
        const lab = { workspaceId: 'group-b', selectionId: 'group-b', name: 'Lab', kind: 'group' } as const;
        const sources = () => projectSources([shop, lab] as never);
        const thread = (id: string, init: Partial<Record<string, unknown>> = {}) => create(SandboxThreadSchema, {
            id, projectId: 'group-a', serverId: 'local', sandboxId: id, workspaceId: `sandbox-${id}`, title: `Thread ${id}`, chatId: `chat-${id}`, online: true, ...init,
        } as never);
        const saved = (id: string, iso: string) => ({ id, title: `Doc ${id}`, kind: 'markdown', updatedAt: at(iso) });

        beforeEach(() => {
            sandboxThreads.mockReset();
            list.mockResolvedValue([artifact('own', '2026-01-01T00:00:00Z')]);
        });

        it('lists running, closed and remote sandbox threads newest first, with one thread read per project', async () => {
            const links = [
                thread('run', { sandboxState: SandboxState.READY, artifacts: [saved('a-run', '2026-01-05T00:00:00Z')] }),
                thread('closed', { sandboxState: SandboxState.PARKED, artifacts: [saved('a-closed', '2026-01-03T00:00:00Z')],
                    sandboxChats: [{ chatId: 'chat-child', title: 'Child thread', artifacts: [saved('a-child', '2026-01-04T00:00:00Z')] }] }),
                thread('arm', { serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm:4000', artifacts: [saved('a-arm', '2026-01-06T00:00:00Z')] }),
                ...Array.from({ length: 27 }, (_, i) => thread(`t${i}`)),
            ];
            sandboxThreads.mockImplementation(async id => id === 'group-a' ? links : []);
            const all = await loadAllArtifacts(sources(), async () => []);
            expect(all.items.map(e => `${e.artifact.name}|${e.thread?.title}|${e.source.workspaceId}|${e.source.baseUrl ?? ''}|${e.source.serverLabel ?? ''}`)).toEqual([
                'Doc a-arm|Thread arm|sandbox-arm|http://arm:4000|ubuntu-arm',
                'Doc a-run|Thread run|sandbox-run||',
                'Doc a-child|Child thread|sandbox-closed||',
                'Doc a-closed|Thread closed|sandbox-closed||',
            ]);
            expect(all.items[0].source.selectionId).toBe('remote:arm:sandbox-arm');
            expect(all.items[0].source.name).toBe('Shop');
            expect(all.items[3].thread?.hash).toBe('#repos/group-a/remote-chats/closed');
            expect(all.items[2].thread?.hash).toBe('#repos/group-a/remote-chats/closed/chat-child');
            // 30 threads, 2 projects: one thread read each, never one per thread or sandbox.
            expect(sandboxThreads.mock.calls.map(c => c[0]).sort()).toEqual(['group-a', 'group-b']);
        });

        it("shows only the project's own threads' artifacts", async () => {
            sandboxThreads.mockImplementation(async id => id === 'group-a' ? [thread('a', { artifacts: [saved('mine', '2026-01-02T00:00:00Z')] })]
                : [thread('b', { projectId: 'group-b', artifacts: [saved('theirs', '2026-01-03T00:00:00Z')] })]);
            const all = await loadAllArtifacts(projectSources([shop] as never), async () => []);
            expect(all.items.map(e => e.artifact.name)).toEqual(['Doc mine']);
        });

        it('names an offline server and keeps the rest, without waiting on a slow thread read', async () => {
            sandboxThreads.mockImplementation(async id => id === 'group-a'
                ? [thread('arm', { serverId: 'arm', serverLabel: 'ubuntu-arm', online: false }), thread('ok', { artifacts: [saved('ok', '2026-01-02T00:00:00Z')] })]
                : new Promise<SandboxThread[]>(() => { /* never answers */ }));
            const all = await loadAllArtifacts(sources(), async ({ workspaceId }) => [artifact(`own-${workspaceId}`, '2026-01-01T00:00:00Z')],
                undefined, 30);
            expect(all.items.map(e => e.artifact.name)).toContain('Doc ok');
            expect(all.items.map(e => e.artifact.path)).toContain('own-group-b');
            expect(all.offlineServers).toEqual(['ubuntu-arm']);
            expect(all.failedServers).toEqual([]);
            expect(all.pending).toBe(0);
        });

        it('shows the thread title on the card, finds it by search, and links to the thread from the viewer', async () => {
            sandboxThreads.mockImplementation(async id => id === 'group-a'
                ? [thread('run', { title: 'Fix the login bug', artifacts: [saved('a-run', '2026-01-05T00:00:00Z')] })] : []);
            location.hash = '#artifacts';
            const { rerender } = render(<ArtifactsView sources={sources()} />);
            await waitFor(() => expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(3));
            expect(screen.getByTestId('projects-artifacts-thread').textContent).toBe('Fix the login bug');
            fireEvent.change(screen.getByTestId('projects-artifacts-search'), { target: { value: 'login' } });
            expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(1);
            fireEvent.click(screen.getByTestId('projects-artifacts-card'));
            expect(location.hash).toBe('#artifacts/sandbox-run/a-run');
            rerender(<ArtifactsView sources={sources()} open={parseOpen(location.hash)} />);
            expect(screen.getByTestId('canvas-panel-stub').textContent).toBe('sandbox-run/a-run');
            expect(screen.getByTestId('projects-artifacts-open-chat').getAttribute('href')).toBe('#repos/group-a/remote-chats/run');
        });

        describe('pictures saved by one thread', () => {
            const pic = (id: string, iso: string) => ({ id, title: `Dialog ${id}`, kind: 'image', updatedAt: at(iso) });
            const load = (artifacts: unknown[], others: unknown[] = []) => {
                sandboxThreads.mockImplementation(async id => id === 'group-a'
                    ? [thread('run', { title: 'Restyle the dialog', artifacts }), thread('other', { title: 'Other', artifacts: others })] : []);
                location.hash = '#artifacts';
                return render(<ArtifactsView sources={sources()} />);
            };

            it('become one card: newest picture, thread title, count; a lone picture and a document keep their own', async () => {
                load([pic('p1', '2026-01-03T00:00:00Z'), pic('p2', '2026-01-04T00:00:00Z'), pic('p3', '2026-01-05T00:00:00Z'), saved('doc', '2026-01-06T00:00:00Z')],
                    [pic('solo', '2026-01-07T00:00:00Z')]);
                // The project's own artifact, the group, the lone picture and the document.
                await waitFor(() => expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(4 + 1));
                const cards = screen.getAllByTestId('projects-artifacts-card').map(c => c.textContent);
                expect(cards.filter(c => c!.includes('3 images'))).toHaveLength(1);
                expect(cards.find(c => c!.includes('3 images'))).toContain('Restyle the dialog');
                expect(cards.some(c => c!.includes('Dialog solo'))).toBe(true);
                expect(cards.some(c => c!.includes('Doc doc'))).toBe(true);
                fireEvent.click(screen.getAllByTestId('projects-artifacts-card').find(c => c.textContent!.includes('3 images'))!);
                expect(location.hash).toBe('#artifacts/sandbox-run/p3');
            });

            it('opens with next and previous over all of them, newest first', async () => {
                const { rerender } = load([pic('p1', '2026-01-03T00:00:00Z'), pic('p2', '2026-01-04T00:00:00Z'), pic('p3', '2026-01-05T00:00:00Z')]);
                await waitFor(() => expect(screen.getAllByTestId('projects-artifacts-card').length).toBeGreaterThan(0));
                rerender(<ArtifactsView sources={sources()} open={{ selectionId: 'sandbox-run', artifactId: 'p3' }} />);
                expect(screen.getByTestId('projects-artifacts-siblings').textContent).toContain('1 / 3');
                expect((screen.getByTestId('projects-artifacts-prev') as HTMLButtonElement).disabled).toBe(true);
                fireEvent.click(screen.getByTestId('projects-artifacts-next'));
                expect(location.hash).toBe('#artifacts/sandbox-run/p2');
            });

            it('show only the matching pictures after a search, and a single match as a plain card', async () => {
                load([pic('p1', '2026-01-03T00:00:00Z'), pic('p2', '2026-01-04T00:00:00Z'), pic('p3', '2026-01-05T00:00:00Z')]);
                await waitFor(() => expect(screen.getAllByTestId('projects-artifacts-card').length).toBeGreaterThan(0));
                fireEvent.change(screen.getByTestId('projects-artifacts-search'), { target: { value: 'dialog p' } });
                expect(screen.getAllByTestId('projects-artifacts-card').map(c => c.textContent).join()).toContain('3 images');
                fireEvent.change(screen.getByTestId('projects-artifacts-search'), { target: { value: 'dialog p1' } });
                expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(1);
                expect(screen.getByTestId('projects-artifacts-card').textContent).not.toContain('images');
            });

            it('group in the Images filter too', async () => {
                load([pic('p1', '2026-01-03T00:00:00Z'), pic('p2', '2026-01-04T00:00:00Z')], [saved('doc', '2026-01-06T00:00:00Z')]);
                await waitFor(() => expect(screen.getAllByTestId('projects-artifacts-card').length).toBeGreaterThan(0));
                fireEvent.click(screen.getByTestId('projects-artifacts-type-images'));
                expect(screen.getAllByTestId('projects-artifacts-card')).toHaveLength(1);
                expect(screen.getByTestId('projects-artifacts-card').textContent).toContain('2 images');
            });
        });
    });
});
