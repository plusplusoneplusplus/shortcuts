/** Project settings > Advanced > Artifacts folder: the folder in use, moving to another one, and a missing one. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { ArtifactsFolderSchema } from '@plusplusoneplusplus/coc-api';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const rpc = { getArtifactsFolder: vi.fn(), moveArtifactsFolder: vi.fn(), cancelArtifactsMove: vi.fn() };
const browseWorkspaceFolders = vi.fn();
vi.mock('../../../../src/react/api/rpc', async importOriginal => ({ ...(await importOriginal<object>()), createRpcClient: () => rpc }));
vi.mock('../../../../src/react/repos/repositoryService', async importOriginal => ({
    ...(await importOriginal<object>()), browseWorkspaceFolders: (...args: unknown[]) => browseWorkspaceFolders(...args),
}));

import { ArtifactsFolderRow } from '../../../../src/react/features/projects-shell/ArtifactsFolderRow';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group' };
const answer = (fields: MessageInitShape<typeof ArtifactsFolderSchema> = {}) => ({
    folder: create(ArtifactsFolderSchema, { defaultPath: '/data/repos', artifactCount: 48, sizeBytes: 36n * 1024n * 1024n, ...fields }),
});

describe('ArtifactsFolderRow', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        rpc.getArtifactsFolder.mockResolvedValue(answer());
        rpc.cancelArtifactsMove.mockResolvedValue({});
    });

    it('moves the artifacts to a browsed folder and follows the move', async () => {
        rpc.moveArtifactsFolder.mockResolvedValue(answer({ move: { path: '/docs/art', copiedFiles: 30, totalFiles: 120, running: true } }));
        browseWorkspaceFolders
            .mockResolvedValueOnce({ path: '/docs', parent: '/', entries: [{ name: 'art' }] })
            .mockResolvedValueOnce({ path: '/docs/art', parent: '/docs', entries: [] });
        render(<ArtifactsFolderRow project={project} />);
        expect(await screen.findByText('/data/repos')).toBeInTheDocument();
        expect(screen.getByTestId('project-settings-artifacts-folder')).toHaveTextContent('Threads on other computers keep saving their artifacts there.');

        fireEvent.click(screen.getByTestId('artifacts-folder-change'));
        expect(screen.getByText('Moves 48 artifacts (36.0 MB) of this project and its threads on the same computer.')).toBeInTheDocument();
        expect(screen.getByTestId('artifacts-folder-move')).toBeDisabled();
        fireEvent.click(screen.getByTestId('artifacts-folder-browse'));
        fireEvent.click(await screen.findByText('art'));
        await waitFor(() => expect(screen.getByTestId('artifacts-folder-path')).toHaveValue('/docs/art'));
        rpc.getArtifactsFolder.mockResolvedValue(answer({ path: '/docs/art' }));
        fireEvent.click(screen.getByTestId('artifacts-folder-move'));

        expect(await screen.findByText('Copied 30 of 120 files to /docs/art')).toBeInTheDocument();
        expect(rpc.moveArtifactsFolder).toHaveBeenCalledWith({ projectId: 'group-p', path: '/docs/art', leaveMissing: false });
        expect(screen.queryByTestId('artifacts-folder-path')).toBeNull();
        expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30');
        fireEvent.click(screen.getByTestId('artifacts-folder-cancel'));
        expect(rpc.cancelArtifactsMove).toHaveBeenCalledWith({ projectId: 'group-p' });

        await waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull(), { timeout: 3000 });
        expect(screen.getByText('/docs/art')).toBeInTheDocument();
    });

    it('keeps the dialog open with the reason when a folder is refused', async () => {
        rpc.moveArtifactsFolder.mockRejectedValue(new Error('/docs/group-p already has files in it. Choose another folder.'));
        render(<ArtifactsFolderRow project={project} />);
        fireEvent.click(await screen.findByTestId('artifacts-folder-change'));
        fireEvent.change(screen.getByTestId('artifacts-folder-path'), { target: { value: ' /docs ' } });
        fireEvent.click(screen.getByTestId('artifacts-folder-move'));
        expect(await screen.findByRole('alert')).toHaveTextContent('already has files in it');
        expect(rpc.moveArtifactsFolder).toHaveBeenCalledWith({ projectId: 'group-p', path: '/docs', leaveMissing: false });
        expect(screen.getByTestId('artifacts-folder-move')).toBeEnabled();
    });

    it('shows a missing folder, tries again, and can start empty elsewhere', async () => {
        rpc.getArtifactsFolder.mockResolvedValue(answer({ path: '/drive/art', missingReason: 'gone', artifactCount: 0, sizeBytes: 0n }));
        rpc.moveArtifactsFolder.mockResolvedValue(answer());
        render(<ArtifactsFolderRow project={project} />);
        expect(await screen.findByRole('alert')).toHaveTextContent("Can't find this folder. Reconnect the drive, or put the folder back.");
        fireEvent.click(screen.getByText('Try again'));
        expect(rpc.getArtifactsFolder).toHaveBeenCalledTimes(2);
        fireEvent.click(screen.getByTestId('artifacts-folder-change'));
        expect(screen.getByText(/The new folder starts empty/)).toBeInTheDocument();
        fireEvent.click(screen.getByText('Use the default folder'));
        await waitFor(() => expect(rpc.moveArtifactsFolder).toHaveBeenCalledWith({ projectId: 'group-p', path: '', leaveMissing: true }));
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });

    it('shows why a move failed', async () => {
        rpc.getArtifactsFolder.mockResolvedValue(answer({ move: { path: '/docs', error: 'No space left on device' } }));
        render(<ArtifactsFolderRow project={project} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('No space left on device');
        expect(screen.getByTestId('artifacts-folder-change')).toBeInTheDocument();
    });
});
