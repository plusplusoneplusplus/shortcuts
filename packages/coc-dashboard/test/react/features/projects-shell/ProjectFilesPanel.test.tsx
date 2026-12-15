/**
 * Tests for the Context tab's instructions card, pinned files and project files browser.
 */

import { timestampNow } from '@bufbuild/protobuf/wkt';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const service = vi.hoisted(() => ({
    listProjectFiles: vi.fn(),
    uploadProjectFile: vi.fn(),
    createProjectFolder: vi.fn(),
    moveProjectFile: vi.fn(),
    pinProjectFile: vi.fn(),
    deleteProjectFile: vi.fn(),
    projectFileUrl: vi.fn((groupId: string, p: string, _base?: string, download?: boolean) => `/files/${groupId}/${p}${download ? '?download=1' : ''}`),
}));
const openTab = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen', () => ({ openUnifiedPanelTab: openTab }));
vi.mock('../../../../src/react/features/repo-detail/explorer/PreviewPane', () => ({
    PreviewPane: (props: { repoId: string; routingRef?: string | null; filePath: string; markdownPreview?: boolean }) => (
        <div data-testid="file-preview" data-owner={props.repoId} data-route={props.routingRef} data-path={props.filePath} data-markdown={props.markdownPreview} />
    ),
}));
vi.mock('../../../../src/react/features/projects-shell/projectFilesService', () => service);
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClientErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

import { ProjectFilesPanel, PROJECT_FILE_DRAG_TYPE } from '../../../../src/react/features/projects-shell/ProjectFilesPanel';
import { ProjectInstructionsOpenerProvider } from '../../../../src/react/features/chat/conversation/tool-calls/ProjectInstructionsLine';
import { buildProjectSections } from '../../../../src/react/features/projects-shell/projectsModel';
import { UnifiedPanelHostProvider } from '../../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';

const project = buildProjectSections([{ id: 'group-a', name: 'A', virtual: true }])[0].projects[0];
const now = timestampNow();
const remoteProject = { ...project, selectionId: 'remote:box:group-a', baseUrl: 'https://remote.test', serverId: 'box', serverLabel: 'Box' };

function viewport(width: number) {
    window.matchMedia = vi.fn((query: string) => ({
        matches: query.includes('min-width: 1024') ? width >= 1024
            : query.includes('max-width: 767') ? width < 768 : width >= 768 && width < 1024,
        media: query, addEventListener() {}, removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
}

function listing(overrides: Record<string, unknown> = {}) {
    return {
        root: '/data/repos/group-a/files',
        path: '',
        entries: [
            { path: 'specs', name: 'specs', isDir: true, size: 0n, updatedAt: now },
            { path: 'design.md', name: 'design.md', isDir: false, size: 2048n, updatedAt: now },
        ],
        pinnedFiles: ['design.md'],
        storage: { usedBytes: 2048n, freeBytes: 5n * 1024n ** 3n },
        ...overrides,
    };
}

function rowFor(path: string): HTMLElement {
    return screen.getAllByTestId('projects-file-row').find(r => r.getAttribute('data-path') === path)!;
}

function openMenu(path: string, item: string) {
    fireEvent.click(within(rowFor(path)).getByTestId('projects-file-menu'));
    fireEvent.click(screen.getByTestId(`projects-file-menu-${item}`));
}

describe('ProjectFilesPanel', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        viewport(1440);
        openTab.mockClear();
        Object.values(service).forEach(fn => fn.mockClear());
        service.listProjectFiles.mockReset().mockResolvedValue(listing());
        service.pinProjectFile.mockReset().mockResolvedValue({ pinnedFiles: [] });
        service.moveProjectFile.mockReset().mockResolvedValue({});
        service.deleteProjectFile.mockReset().mockResolvedValue({});
        service.createProjectFolder.mockReset().mockResolvedValue({});
        service.uploadProjectFile.mockReset().mockImplementation(async (_g: string, folder: string, file: File) => ({ path: folder ? `${folder}/${file.name}` : file.name }));
    });

    it.each([project, remoteProject])('opens rows and pins in the chat panel on $selectionId', async target => {
        const browser = vi.spyOn(window, 'open').mockReturnValue(null);
        render(<UnifiedPanelHostProvider host={{ workspaceId: 'group-a', chatId: 'chat-current' }}>
            <ProjectFilesPanel project={target} canEdit={false} />
        </UnifiedPanelHostProvider>);
        await screen.findAllByTestId('projects-file-row');
        fireEvent.click(within(rowFor('design.md')).getByText('design.md'));
        fireEvent.click(within(screen.getByTestId('projects-pinned-file')).getByRole('button', { name: 'design.md' }));
        expect(openTab).toHaveBeenCalledTimes(2);
        expect(openTab).toHaveBeenLastCalledWith('group-a', {
            kind: 'file', ownerWorkspaceId: 'group-a', ownerRoutingRef: target.baseUrl ? target.selectionId : null,
            chatId: 'chat-current', resourceId: '__workspace_preview__:/data/repos/group-a/files/design.md', label: 'design.md',
            ...(target.baseUrl ? { repoLabel: 'Box' } : {}),
        });
        expect(browser).not.toHaveBeenCalled();
        expect(service.listProjectFiles).toHaveBeenCalledWith('group-a', '', target.baseUrl);
    });

    it('opens from Environment without a host and reveals the panel', async () => {
        const reveal = vi.fn();
        render(<ProjectFilesPanel project={remoteProject} chatId="orchestrator" canEdit={false} onOpenInPanel={reveal} />);
        await screen.findAllByTestId('projects-file-row');
        openMenu('design.md', 'open');
        expect(openTab).toHaveBeenCalledWith('group-a', expect.objectContaining({ chatId: 'orchestrator', ownerRoutingRef: remoteProject.selectionId }));
        expect(reveal).toHaveBeenCalledOnce();
    });

    it.each([375, 900, 1023])('shows a full-width remote preview at %ipx and returns to the list', async width => {
        viewport(width);
        const reveal = vi.fn();
        const browser = vi.spyOn(window, 'open').mockReturnValue(null);
        render(<ProjectFilesPanel project={remoteProject} canEdit={false} onOpenInPanel={reveal} />);
        await screen.findAllByTestId('projects-file-row');
        fireEvent.click(within(screen.getByTestId('projects-pinned-file')).getByRole('button', { name: 'design.md' }));
        const preview = await screen.findByTestId('file-preview');
        expect(preview.getAttribute('data-route')).toBe(remoteProject.selectionId);
        expect(preview.getAttribute('data-path')).toBe('__workspace_preview__:/data/repos/group-a/files/design.md');
        expect(preview.getAttribute('data-markdown')).toBe('true');
        expect(openTab).not.toHaveBeenCalled();
        expect(browser).not.toHaveBeenCalled();
        expect(reveal).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('project-file-back'));
        expect(screen.queryByTestId('project-file-full-width')).toBeNull();
        expect(rowFor('design.md')).toBeTruthy();
    });

    it('uses the panel at exactly 1024px', async () => {
        viewport(1024);
        render(<ProjectFilesPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-file-row');
        openMenu('design.md', 'open');
        expect(openTab).toHaveBeenCalledOnce();
        expect(screen.queryByTestId('project-file-full-width')).toBeNull();
    });

    it.each(['README', 'package.lock', 'view.mdx', 'picture.png'])('previews supported file %s using the server format policy', async path => {
        service.listProjectFiles.mockResolvedValue(listing({ entries: [{ path, name: path, isDir: false, size: 20n, updatedAt: now }] }));
        render(<ProjectFilesPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-file-row');
        fireEvent.click(within(rowFor(path)).getByText(path));
        expect(openTab).toHaveBeenCalledWith('group-a', expect.objectContaining({ label: path }));
    });

    it('returns from a narrow local preview with Escape', async () => {
        viewport(375);
        render(<ProjectFilesPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-file-row');
        openMenu('design.md', 'open');
        await screen.findByTestId('file-preview');
        fireEvent.keyDown(document, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByTestId('project-file-full-width')).toBeNull());
        expect(rowFor('design.md')).toBeTruthy();
    });

    it.each([375, 1440])('keeps unsupported files and explicit browser menu actions on their server at %ipx', async width => {
        viewport(width);
        const browser = vi.spyOn(window, 'open').mockReturnValue(null);
        service.listProjectFiles.mockResolvedValue(listing({ entries: [
            { path: 'manual.pdf', name: 'manual.pdf', isDir: false, size: 20n, updatedAt: now },
            { path: 'design.md', name: 'design.md', isDir: false, size: 20n, updatedAt: now },
        ] }));
        render(<ProjectFilesPanel project={remoteProject} canEdit={false} />);
        await screen.findAllByTestId('projects-file-row');
        fireEvent.click(within(rowFor('manual.pdf')).getByText('manual.pdf'));
        openMenu('design.md', 'open-browser');
        expect(browser).toHaveBeenCalledTimes(2);
        expect(service.projectFileUrl).toHaveBeenCalledWith('group-a', 'manual.pdf', remoteProject.baseUrl);
        expect(service.projectFileUrl).toHaveBeenCalledWith('group-a', 'design.md', remoteProject.baseUrl);
        expect(browser).toHaveBeenLastCalledWith('/files/group-a/design.md', '_blank', 'noopener');
        expect(openTab).not.toHaveBeenCalled();
    });

    it('keeps download separate from opening and omits file actions on folders', async () => {
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        render(<ProjectFilesPanel project={remoteProject} canEdit={false} />);
        await screen.findAllByTestId('projects-file-row');
        openMenu('design.md', 'download');
        expect(service.projectFileUrl).toHaveBeenCalledWith('group-a', 'design.md', remoteProject.baseUrl, true);
        expect(openTab).not.toHaveBeenCalled();
        fireEvent.click(within(rowFor('specs')).getByTestId('projects-file-menu'));
        expect(screen.queryByTestId('projects-file-menu-open')).toBeNull();
        expect(screen.queryByTestId('projects-file-menu-open-browser')).toBeNull();
    });

    it('shows instructions, pinned files, the listing and storage', async () => {
        render(<ProjectFilesPanel project={project} instructions="Always open a PR." canEdit />);
        await screen.findAllByTestId('projects-file-row');
        expect(screen.getByTestId('projects-instructions-card').textContent).toContain('Always open a PR.');
        expect(screen.getAllByTestId('projects-pinned-file').map(r => r.textContent)).toEqual(['design.mdUnpin']);
        expect(screen.getAllByTestId('projects-file-row').map(r => r.getAttribute('data-path'))).toEqual(['specs', 'design.md']);
        expect(within(rowFor('design.md')).getByTestId('projects-file-pinned')).toBeTruthy();
        expect(screen.getByTestId('projects-files-storage').textContent).toContain('5.0 GB free');
        expect(service.listProjectFiles).toHaveBeenCalledWith('group-a', '', undefined);
    });

    it('opens the instructions editor through the opener', async () => {
        const open = vi.fn();
        render(
            <ProjectInstructionsOpenerProvider value={open}>
                <ProjectFilesPanel project={project} canEdit />
            </ProjectInstructionsOpenerProvider>,
        );
        expect(screen.getByTestId('projects-instructions-card').textContent).toContain('No instructions yet');
        fireEvent.click(screen.getByTestId('projects-instructions-edit'));
        expect(open).toHaveBeenCalledWith('group-a');
    });

    it('opens folders and goes back with the breadcrumbs', async () => {
        render(<ProjectFilesPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-file-row');
        service.listProjectFiles.mockResolvedValueOnce(listing({ path: 'specs', entries: [] }));
        fireEvent.click(within(rowFor('specs')).getByText('specs'));
        await waitFor(() => expect(service.listProjectFiles).toHaveBeenLastCalledWith('group-a', 'specs', undefined));
        expect((await screen.findByTestId('projects-files-empty')).textContent).toContain('This folder is empty.');
        fireEvent.click(within(screen.getByTestId('projects-files-crumbs')).getByText('Files'));
        await waitFor(() => expect(service.listProjectFiles).toHaveBeenLastCalledWith('group-a', '', undefined));
    });

    it('pins, unpins, renames and deletes from the row menu', async () => {
        service.listProjectFiles.mockResolvedValue(listing({
            entries: [{ path: 'notes.md', name: 'notes.md', isDir: false, size: 10n, updatedAt: now }],
            pinnedFiles: [],
        }));
        render(<ProjectFilesPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-file-row');

        openMenu('notes.md', 'pin');
        await waitFor(() => expect(service.pinProjectFile).toHaveBeenCalledWith('group-a', 'notes.md', true, undefined));

        openMenu('notes.md', 'rename');
        const input = screen.getByTestId('projects-files-rename');
        fireEvent.change(input, { target: { value: 'plan.md' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => expect(service.moveProjectFile).toHaveBeenCalledWith('group-a', 'notes.md', 'plan.md', undefined));

        await screen.findAllByTestId('projects-file-row');
        openMenu('notes.md', 'delete');
        fireEvent.click(screen.getByTestId('projects-files-delete-yes'));
        await waitFor(() => expect(service.deleteProjectFile).toHaveBeenCalledWith('group-a', 'notes.md', undefined));
    });

    it('unpins from the Pinned list', async () => {
        render(<ProjectFilesPanel project={project} canEdit />);
        fireEvent.click(await screen.findByTestId('projects-unpin'));
        await waitFor(() => expect(service.pinProjectFile).toHaveBeenCalledWith('group-a', 'design.md', false, undefined));
    });

    it('rejects folder names with slashes and creates valid ones in the open folder', async () => {
        render(<ProjectFilesPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-file-row');
        fireEvent.click(screen.getByTestId('projects-files-new-folder'));
        let input = screen.getByTestId('projects-files-folder-name');
        fireEvent.change(input, { target: { value: 'a/b' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(service.createProjectFolder).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('projects-files-new-folder'));
        input = screen.getByTestId('projects-files-folder-name');
        fireEvent.change(input, { target: { value: 'drafts' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => expect(service.createProjectFolder).toHaveBeenCalledWith('group-a', 'drafts', undefined));
    });

    it('uploads picked files, and pins files dropped on the pin zone', async () => {
        render(<ProjectFilesPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-file-row');
        const file = new File(['hi'], 'brief.txt', { type: 'text/plain' });
        fireEvent.change(screen.getByTestId('projects-files-input'), { target: { files: [file] } });
        await waitFor(() => expect(service.uploadProjectFile).toHaveBeenCalledWith('group-a', '', file, undefined));
        expect(service.pinProjectFile).not.toHaveBeenCalled();

        const dropped = new File(['x'], 'ref.md');
        fireEvent.drop(screen.getByTestId('projects-pin-drop'), { dataTransfer: { files: [dropped], types: ['Files'], getData: () => '' } });
        await waitFor(() => expect(service.pinProjectFile).toHaveBeenCalledWith('group-a', 'ref.md', true, undefined));
    });

    it('pins a project file row dragged onto the pin zone', async () => {
        render(<ProjectFilesPanel project={project} canEdit />);
        await screen.findAllByTestId('projects-file-row');
        fireEvent.drop(screen.getByTestId('projects-pin-drop'), {
            dataTransfer: { files: [], types: [PROJECT_FILE_DRAG_TYPE], getData: (t: string) => (t === PROJECT_FILE_DRAG_TYPE ? 'specs/api.md' : '') },
        });
        await waitFor(() => expect(service.pinProjectFile).toHaveBeenCalledWith('group-a', 'specs/api.md', true, undefined));
    });

    it('is read-only without edit rights and shows load errors', async () => {
        render(<ProjectFilesPanel project={project} canEdit={false} />);
        await screen.findAllByTestId('projects-file-row');
        expect(screen.queryByTestId('projects-files-upload')).toBeNull();
        expect(screen.queryByTestId('projects-pin-drop')).toBeNull();
        expect(screen.queryByTestId('projects-unpin')).toBeNull();
        fireEvent.click(within(rowFor('design.md')).getByTestId('projects-file-menu'));
        expect(screen.queryByTestId('projects-file-menu-delete')).toBeNull();
        expect(screen.getByTestId('projects-file-menu-download')).toBeTruthy();
    });

    it('shows an error when the listing fails', async () => {
        service.listProjectFiles.mockReset().mockRejectedValue(new Error('down'));
        render(<ProjectFilesPanel project={project} canEdit />);
        expect((await screen.findByRole('alert')).textContent).toBe('Could not load project files.');
    });
});
