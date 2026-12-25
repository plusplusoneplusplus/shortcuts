/** Project settings as a file: export it, preview an import, place a folder, and import. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ImportProjectResponseSchema, ProjectConfigNoteKind as Kind } from '@plusplusoneplusplus/coc-api';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const rpc = { exportProject: vi.fn(), importProject: vi.fn() };
const download = vi.fn();
vi.mock('../../../../src/react/api/rpc', async importOriginal => ({ ...(await importOriginal<object>()), createRpcClient: () => rpc }));
vi.mock('../../../../src/react/features/canvas/hooks/useCanvasExport', async importOriginal => ({
    ...(await importOriginal<object>()), browserDownloadBlob: (...args: unknown[]) => download(...args),
}));

import { ProjectConfigRows } from '../../../../src/react/features/projects-shell/ProjectConfigRows';
import { ProjectImportDialog } from '../../../../src/react/features/projects-shell/ProjectImportDialog';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group' };
const TEXT = '{"version":1,"name":"Platform"}';
const file = Object.assign(new File([TEXT], 'platform.coc-project.json'), { text: async () => TEXT });
const answer = (fields: MessageInitShape<typeof ImportProjectResponseSchema>) => create(ImportProjectResponseSchema, fields);
const json = JSON.stringify;

describe('project settings files', () => {
    beforeEach(() => vi.resetAllMocks());

    it('saves the file under the name the server gives', async () => {
        rpc.exportProject.mockResolvedValue({ json: TEXT, fileName: 'platform.coc-project.json', notes: [] });
        render(<ProjectConfigRows project={project} onImported={vi.fn()} />);
        fireEvent.click(screen.getByTestId('project-settings-export'));
        await waitFor(() => expect(download).toHaveBeenCalledWith(expect.any(Blob), 'platform.coc-project.json'));
        expect(rpc.exportProject).toHaveBeenCalledWith({ projectId: 'group-p' });
    });

    it('says so when the server has no settings files', async () => {
        rpc.exportProject.mockRejectedValue(new ConnectError('nope', Code.Unimplemented));
        render(<ProjectConfigRows project={project} onImported={vi.fn()} />);
        fireEvent.click(screen.getByTestId('project-settings-export'));
        expect(await screen.findByRole('alert')).toHaveTextContent('It needs the Rust server.');
        expect(download).not.toHaveBeenCalled();
    });

    it('replaces the settings only after the changes were shown', async () => {
        const onImported = vi.fn();
        rpc.importProject.mockResolvedValue(answer({
            project: { id: 'group-p' },
            changes: [
                { setting: 'name', before: json('Old'), after: json('Platform') },
                { setting: 'threadModel', after: json({ provider: 'claude', model: 'opus', effort: 'high' }) },
                { setting: 'usageLimitAutoRetry', before: 'true' },
                { setting: 'repos', item: 'https://github.com/acme/web.git', after: json({ url: 'https://github.com/acme/web.git', branch: 'main', readOnly: true }) },
                { setting: 'environment', before: json({ name: 'Web build', variables: { PORT: '1' } }), after: json({ name: 'Web build', variables: { PORT: '2' } }) },
                { setting: 'accounts', item: 'github.com', before: json('sam'), after: '' },
            ],
        }));
        render(<ProjectConfigRows project={project} onImported={onImported} />);
        fireEvent.change(screen.getByTestId('project-settings-import-input'), { target: { files: [file] } });
        const changes = await screen.findByTestId('project-import-changes');
        expect(changes).toHaveTextContent('Platform (was Old)');
        expect(changes).toHaveTextContent('Claude · opus · high');
        expect(changes).toHaveTextContent('Default (was On)');
        expect(changes).toHaveTextContent('acme/web · main · read-only');
        expect(changes).toHaveTextContent('Web build · PORT (edited)');
        expect(changes).toHaveTextContent('Automatic on github.com (was sam on github.com)');
        expect(rpc.importProject.mock.calls).toEqual([[{ json: TEXT, projectId: 'group-p', folders: {}, validateOnly: true }]]);

        fireEvent.click(screen.getByTestId('project-import-submit'));
        await waitFor(() => expect(onImported).toHaveBeenCalledWith(expect.objectContaining({ id: 'group-p' })));
        expect(rpc.importProject).toHaveBeenLastCalledWith({ json: TEXT, projectId: 'group-p', folders: {} });
        expect(screen.queryByTestId('project-import')).toBeNull();
    });

    it('has nothing to import when the project already has the settings', async () => {
        rpc.importProject.mockResolvedValue(answer({}));
        render(<ProjectImportDialog file={file} project={project} onClose={vi.fn()} onImported={vi.fn()} />);
        expect(await screen.findByText('The project already has these settings.')).toBeInTheDocument();
        expect(screen.getByTestId('project-import-submit')).toBeDisabled();
    });

    it('names what a new project needs here, and keeps the folder the server accepts', async () => {
        const folder = { kind: Kind.FOLDER, name: 'design' };
        const secret = { kind: Kind.SECRET, name: 'API_TOKEN', detail: 'Web build' };
        const changes = [{ setting: 'name', after: json('Platform') }];
        const setupCommands = [{ repoUrl: 'https://github.com/acme/web', command: 'npm ci', copy: ['.env.local'] }];
        rpc.importProject.mockResolvedValueOnce(answer({ changes, setupCommands, notes: [folder, secret] }));
        const onImported = vi.fn();
        render(<ProjectImportDialog file={file} onClose={vi.fn()} onImported={onImported} />);
        const notes = await screen.findByTestId('project-import-notes');
        expect(notes).toHaveTextContent('Secret of "Web build". Enter it in Settings after the import.');
        expect(screen.getByTestId('project-import-commands')).toHaveTextContent('acme/webnpm ciCopies .env.local');

        fireEvent.click(screen.getByTestId('project-import-folder-choose'));
        fireEvent.change(screen.getByTestId('project-import-folder-path'), { target: { value: '/nowhere' } });
        rpc.importProject.mockRejectedValueOnce(new Error('folders: there is no folder at that path'));
        fireEvent.click(screen.getByTestId('project-import-folder-use'));
        expect(await screen.findByRole('alert')).toHaveTextContent('there is no folder');

        fireEvent.change(screen.getByTestId('project-import-folder-path'), { target: { value: '/work/design' } });
        rpc.importProject.mockResolvedValueOnce(answer({ changes, setupCommands, notes: [secret] }));
        fireEvent.click(screen.getByTestId('project-import-folder-use'));
        expect(await screen.findByText('/work/design')).toBeInTheDocument();

        rpc.importProject.mockResolvedValueOnce(answer({ project: { id: 'group-new' } }));
        fireEvent.click(screen.getByTestId('project-import-submit'));
        await waitFor(() => expect(onImported).toHaveBeenCalled());
        expect(rpc.importProject).toHaveBeenLastCalledWith({ json: TEXT, projectId: undefined, folders: { design: '/work/design' } });
    });

    it('shows why a file was refused and imports nothing', async () => {
        rpc.importProject.mockRejectedValue(new Error('This file has a setting this version does not know: "colour"'));
        render(<ProjectImportDialog file={file} onClose={vi.fn()} onImported={vi.fn()} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('"colour"');
        expect(screen.getByTestId('project-import-submit')).toBeDisabled();
    });
});
