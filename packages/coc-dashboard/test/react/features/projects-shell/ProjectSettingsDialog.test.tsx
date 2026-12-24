/**
 * Tests for the Project settings window: sections, instructions with a
 * character count, default models per role, the usage-limit override,
 * Archive / Delete hand-offs and the Advanced page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const getRepoGroup = vi.fn();
const saveProjectSettingsPatch = vi.fn();
const restartProjectChat = vi.fn();
const resetProjectChat = vi.fn();
let aiSelection: { resolved: Record<string, unknown>; dirty: boolean };

vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal =>
    (await import('../../../helpers/project-rpc')).repoGroupServiceWith(importOriginal, { get: (...a: unknown[]) => getRepoGroup(...a) }));
// Saves are recorded as group patches ({ instructions }, { models: { threads } }, ...).
vi.mock('../../../../src/react/features/projects-shell/projectActions', async importOriginal => {
    const { groupPatch, groupProject } = await import('../../../helpers/project-rpc');
    return {
        ...(await importOriginal<object>()),
        restartProjectChat: (...args: unknown[]) => restartProjectChat(...args),
        resetProjectChat: (...args: unknown[]) => resetProjectChat(...args),
        saveProjectSettingsPatch: async (id: string, fields: any, paths: string[], baseUrl?: string) =>
            groupProject(await saveProjectSettingsPatch(id, groupPatch(fields, paths), baseUrl)),
    };
});
const listSavedEnvironments = vi.fn();
vi.mock('../../../../src/react/api/rpc', async importOriginal => ({
    ...(await importOriginal<object>()),
    createRpcClient: () => ({
        listSavedEnvironments: (...args: unknown[]) => listSavedEnvironments(...args),
        // The dialog's plugin rows read ExtensionService through the same client. Plugins
        // are not under test here: a failed read hides them, as it does in the app.
        listExtensions: () => Promise.reject(new Error('plugins are not part of these tests')),
        getArtifactsFolder: () => Promise.reject(new Error('the artifacts folder has its own tests')),
    }),
}));
vi.mock('../../../../src/react/shared/ModalJobAiControls', () => ({
    useModalJobAiSelection: () => aiSelection,
    ModalJobAiControls: ({ testIdPrefix }: { testIdPrefix: string }) => <div data-testid={`${testIdPrefix}-ai-controls`} />,
}));

import { RowMenuButton } from '../../../../src/react/features/projects-shell/RowMenu';
import { ProjectSettingsDialog } from '../../../../src/react/features/projects-shell/ProjectSettingsDialog';

const project: ShellProject = { selectionId: 'group-p', workspaceId: 'group-p', name: 'Platform', kind: 'group', icon: 'code', color: 'blue' };
const details = { id: 'group-p', name: 'Platform', members: [], instructions: 'Open PRs.', orchestratorProcessId: 'queue_o1' };

function renderDialog(overrides: Partial<Parameters<typeof ProjectSettingsDialog>[0]> = {}) {
    const props = {
        project, onClose: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(), onAppearanceSaved: vi.fn(),
        renderEnvironment: () => <div data-testid="env-stub" />,
        ...overrides,
    };
    render(<ProjectSettingsDialog {...props} />);
    return props;
}

describe('ProjectSettingsDialog', () => {
    beforeEach(() => {
        getRepoGroup.mockReset().mockResolvedValue(details);
        restartProjectChat.mockReset().mockResolvedValue(undefined);
        resetProjectChat.mockReset().mockResolvedValue(undefined);
        listSavedEnvironments.mockReset().mockResolvedValue({ environments: [] });
        saveProjectSettingsPatch.mockReset().mockImplementation(async (_id, patch) => ({ ...details, ...patch }));
        aiSelection = { resolved: { provider: 'claude', effortTier: 'high' }, dirty: false };
    });

    it('loads the project and shows General with its instructions and count', async () => {
        renderDialog();
        const textarea = await screen.findByTestId('project-settings-instructions') as HTMLTextAreaElement;
        expect(getRepoGroup).toHaveBeenCalledWith('group-p', undefined);
        expect(textarea.value).toBe('Open PRs.');
        expect(screen.getByTestId('project-settings-instructions-count').textContent).toBe('9 / 16,000');
        expect(screen.queryByTestId('project-settings-instructions-save')).toBeNull();
    });

    it('focuses the instructions when opened from Manage', async () => {
        renderDialog({ focus: 'instructions' });
        const textarea = await screen.findByTestId('project-settings-instructions');
        await vi.waitFor(() => expect(document.activeElement).toBe(textarea));
    });

    it('saves edited instructions, and clears them when emptied', async () => {
        renderDialog();
        const textarea = await screen.findByTestId('project-settings-instructions');
        fireEvent.change(textarea, { target: { value: 'Keep CI green.' } });
        fireEvent.click(screen.getByTestId('project-settings-instructions-save'));
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenCalledWith('group-p', { instructions: 'Keep CI green.' }, undefined));
        expect(await screen.findByText('Saved')).toBeTruthy();

        fireEvent.change(textarea, { target: { value: '  ' } });
        fireEvent.click(screen.getByTestId('project-settings-instructions-save'));
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenLastCalledWith('group-p', { instructions: null }, undefined));
    });

    it('renames on blur and tells the shell to refresh', async () => {
        const props = renderDialog();
        const name = await screen.findByTestId('project-settings-name');
        fireEvent.change(name, { target: { value: 'Platform 2' } });
        fireEvent.blur(name);
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenCalledWith('group-p', { name: 'Platform 2' }, undefined));
        await vi.waitFor(() => expect(props.onAppearanceSaved).toHaveBeenCalled());
    });

    it('sets a role default with Choose and clears it again', async () => {
        renderDialog();
        fireEvent.click(await screen.findByTestId('project-settings-model-threads-choose'));
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenCalledWith('group-p', { models: { threads: { provider: 'claude', effortTier: 'high' } } }, undefined));
        expect(await screen.findByTestId('project-settings-threads-ai-controls')).toBeTruthy();
        fireEvent.click(screen.getByTestId('project-settings-model-threads-clear'));
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenLastCalledWith('group-p', { models: { threads: null } }, undefined));
        expect(await screen.findByTestId('project-settings-model-threads-choose')).toBeTruthy();
    });

    it('hides model defaults for a remote project', async () => {
        renderDialog({ project: { ...project, baseUrl: 'http://remote', serverLabel: 'Devbox' } });
        await screen.findByTestId('project-settings-general');
        expect(screen.queryByTestId('project-settings-model-threads')).toBeNull();
        expect(screen.getByText(/server that owns this project/)).toBeTruthy();
    });

    it.each([undefined, 'http://remote'])('restarts the orchestrator on its owning server (%s)', async baseUrl => {
        let finish!: () => void;
        restartProjectChat.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
        renderDialog({ project: { ...project, baseUrl } });
        const restart = await screen.findByTestId('project-settings-orchestrator-restart') as HTMLButtonElement;
        fireEvent.click(restart);
        expect(restartProjectChat).toHaveBeenCalledWith('group-p', baseUrl);
        expect(restart.disabled).toBe(true);
        fireEvent.click(restart);
        expect(restartProjectChat).toHaveBeenCalledTimes(1);
        await act(async () => finish());
        expect(await screen.findByText('Restarted')).toBeTruthy();
        expect(restart.disabled).toBe(false);
    });

    it('reports a restart failure and allows retry', async () => {
        restartProjectChat.mockRejectedValueOnce(new Error('restart failed'));
        renderDialog();
        const restart = await screen.findByTestId('project-settings-orchestrator-restart') as HTMLButtonElement;
        fireEvent.click(restart);
        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(restart.disabled).toBe(false);
        fireEvent.click(restart);
        expect(await screen.findByText('Restarted')).toBeTruthy();
    });

    it.each([undefined, 'http://remote'])('requires confirmation before resetting history on the owning server (%s)', async baseUrl => {
        renderDialog({ project: { ...project, baseUrl } });
        const reset = await screen.findByTestId('project-settings-orchestrator-reset');
        fireEvent.click(reset);
        expect(resetProjectChat).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('Cancel'));
        expect(screen.queryByTestId('project-settings-orchestrator-reset-confirm')).toBeNull();
        fireEvent.click(screen.getByTestId('project-settings-orchestrator-reset'));
        fireEvent.click(screen.getByTestId('project-settings-orchestrator-reset-confirm'));
        await screen.findByText('Conversation reset');
        expect(resetProjectChat).toHaveBeenCalledWith('group-p', baseUrl);
        expect(restartProjectChat).not.toHaveBeenCalled();
    });

    it('reports reset failures', async () => {
        resetProjectChat.mockRejectedValueOnce(new Error('orchestrator must be idle'));
        renderDialog();
        fireEvent.click(await screen.findByTestId('project-settings-orchestrator-reset'));
        fireEvent.click(screen.getByTestId('project-settings-orchestrator-reset-confirm'));
        expect(await screen.findByRole('alert')).toBeTruthy();
        expect((screen.getByTestId('project-settings-orchestrator-reset') as HTMLButtonElement).disabled).toBe(false);
    });

    it('hides restart before an orchestrator exists', async () => {
        getRepoGroup.mockResolvedValue({ ...details, orchestratorProcessId: undefined });
        renderDialog();
        await screen.findByTestId('project-settings-general');
        expect(screen.queryByTestId('project-settings-orchestrator-restart')).toBeNull();
        expect(screen.queryByTestId('project-settings-orchestrator-reset')).toBeNull();
    });

    it('saves the usage-limit override and its reset to the Chat setting', async () => {
        renderDialog();
        const select = await screen.findByTestId('project-settings-usage-limit-select') as HTMLSelectElement;
        expect(select.value).toBe('default');
        fireEvent.change(select, { target: { value: 'off' } });
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenCalledWith('group-p', { usageLimitAutoRetry: false }, undefined));
        fireEvent.change(select, { target: { value: 'default' } });
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenLastCalledWith('group-p', { usageLimitAutoRetry: null }, undefined));
    });

    it('closes before handing Archive and Delete to the shell', async () => {
        const props = renderDialog();
        fireEvent.click(await screen.findByTestId('project-settings-archive'));
        expect(props.onClose).toHaveBeenCalled();
        expect(props.onArchive).toHaveBeenCalledWith(project);
        fireEvent.click(screen.getByTestId('project-settings-delete'));
        expect(props.onDelete).toHaveBeenCalledWith(project);
    });

    it('shows Environment and Advanced pages', async () => {
        renderDialog();
        await screen.findByTestId('project-settings-general');
        await act(async () => { fireEvent.click(screen.getByTestId('project-settings-nav-environment')); });
        expect(screen.getByTestId('env-stub')).toBeTruthy();
        fireEvent.click(screen.getByTestId('project-settings-nav-advanced'));
        expect(screen.getByText('group-p')).toBeTruthy();
        expect(screen.getByTestId('project-settings-orchestrator-link').getAttribute('href')).toContain('queue_o1');
    });

    it('picks a saved environment for the project on the Environment page, and clears it', async () => {
        listSavedEnvironments.mockResolvedValue({ environments: [{ id: 'env_aa11bb', name: 'Node app' }] });
        renderDialog();
        await screen.findByTestId('project-settings-general');
        await act(async () => { fireEvent.click(screen.getByTestId('project-settings-nav-environment')); });
        const select = await screen.findByTestId('project-settings-saved-environment-select') as HTMLSelectElement;
        await vi.waitFor(() => expect(select.disabled).toBe(false));
        expect([...select.options].map(o => o.textContent)).toEqual(['None', 'Node app']);
        fireEvent.change(select, { target: { value: 'env_aa11bb' } });
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenCalledWith('group-p', { environmentId: 'env_aa11bb' }, undefined));
        fireEvent.change(select, { target: { value: '' } });
        await vi.waitFor(() => expect(saveProjectSettingsPatch).toHaveBeenLastCalledWith('group-p', { environmentId: null }, undefined));
    });

    it('shows a load error', async () => {
        getRepoGroup.mockRejectedValue(new Error('gone'));
        renderDialog();
        expect(await screen.findByRole('alert')).toBeTruthy();
    });
});

describe('ProjectSettingsDialog focus', () => {
    beforeEach(() => {
        getRepoGroup.mockReset().mockResolvedValue(details);
    });

    function Harness({ via }: { via: 'gear' | 'menu' }) {
        const [open, setOpen] = useState(false);
        return (
            <>
                {via === 'gear'
                    ? <button type="button" aria-label="Project settings" onClick={() => setOpen(true)}>⚙</button>
                    : <RowMenuButton name="Platform" items={[{ id: 'settings', label: 'Settings' }]} onSelect={() => setOpen(true)}
                        buttonTestId="menu-button" menuTestId="menu" itemTestIdPrefix="menu-item-" />}
                {open && <ProjectSettingsDialog project={project} onClose={() => setOpen(false)} onArchive={vi.fn()} onDelete={vi.fn()} onAppearanceSaved={vi.fn()}
                    renderEnvironment={() => <div />} />}
            </>
        );
    }

    it('returns to the gear after Esc', async () => {
        render(<Harness via="gear" />);
        const gear = screen.getByRole('button', { name: 'Project settings' });
        gear.focus();
        fireEvent.click(gear);
        await screen.findByTestId('project-settings');
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('project-settings')).toBeNull();
        expect(gear).toHaveFocus();
    });

    it('returns to the ⋯ menu button after Esc', async () => {
        render(<Harness via="menu" />);
        const button = screen.getByTestId('menu-button');
        fireEvent.click(button);
        const item = screen.getByTestId('menu-item-settings');
        item.focus();
        fireEvent.click(item);
        await screen.findByTestId('project-settings');
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('project-settings')).toBeNull();
        expect(button).toHaveFocus();
    });
});
