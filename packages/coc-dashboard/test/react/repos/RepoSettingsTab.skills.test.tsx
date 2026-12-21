/**
 * Regression tests for RepoSettingsTab navigation behavior.
 */

import { rpcFetch } from '../../helpers/rpc-fetch';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import type { SettingsSection } from '../../../src/react/types/dashboard';

// Skill calls, answered by the `skills` fakes below (same names, minus the client).
vi.mock('../../../src/react/features/skills/skillExtensions', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../../src/react/features/skills/skillExtensions')>(),
    deleteSkill: (_client: unknown, ...args: unknown[]) => (mockClient.skills.deleteSkill as (...a: unknown[]) => unknown)(...args),
    getRepoSkillFolder: (_client: unknown, ...args: unknown[]) => (mockClient.skills.getRepoSkillFolder as (...a: unknown[]) => unknown)(...args),
    getSkill: (_client: unknown, ...args: unknown[]) => (mockClient.skills.getSkill as (...a: unknown[]) => unknown)(...args),
    getSkillSettings: (_client: unknown, ...args: unknown[]) => (mockClient.skills.getSkillSettings as (...a: unknown[]) => unknown)(...args),
    listBundledSkills: (_client: unknown, ...args: unknown[]) => (mockClient.skills.listBundledSkills as (...a: unknown[]) => unknown)(...args),
    listSkills: (_client: unknown, ...args: unknown[]) => (mockClient.skills.listSkills as (...a: unknown[]) => unknown)(...args),
    listSkillConflicts: async () => [],
    setSkillSettings: (_client: unknown, ...args: unknown[]) => (mockClient.skills.setSkillSettings as (...a: unknown[]) => unknown)(...args),
}));

const mockFetchApi = vi.hoisted(() => vi.fn());
const mockToast = vi.hoisted(() => vi.fn());
const mockClient = vi.hoisted(() => ({
    skills: {
        listSkills: vi.fn(),
        getSkillSettings: vi.fn(),
        setSkillSettings: vi.fn(),
        getSkill: vi.fn(),
        deleteSkill: vi.fn(),
        listBundledSkills: vi.fn(),
        getRepoSkillFolder: vi.fn(),
    },
    preferences: {
        getRepo: vi.fn(),
        patchRepo: vi.fn(),
        getTaskSettings: vi.fn(),
    },
    workspaces: {
        getInstructions: vi.fn(),
        updateInstruction: vi.fn(),
        gitInfo: vi.fn(),
    },
    // Chat reads (the Info section's recent processes) go through chatReads(client).
    processes: {
        list: vi.fn(async () => ({ processes: [], total: 0, limit: 10, offset: 0 })),
    },
}));

vi.mock('../../../src/react/hooks/useApi', () => ({
    fetchApi: (...args: any[]) => mockFetchApi(...args),
}));

// Repo instructions are `instructions.<mode>` WORKSPACE settings over SettingService:
// answered from `workspaces.getInstructions` and written through `workspaces.updateInstruction`.
(mockClient as any).options = {
    baseUrl: '', apiBasePath: '/api',
    fetch: rpcFetch({
        'SettingService/GetSettings': async req => {
            const view = await mockClient.workspaces.getInstructions(req.scope.id) ?? {};
            return { values: Object.fromEntries(Object.entries(view).filter(([, v]) => typeof v === 'string').map(([mode, v]) => [`instructions.${mode}`, v])) };
        },
        'SettingService/UpdateSettings': async req => {
            for (const [key, content] of Object.entries(req.values ?? {})) {
                await mockClient.workspaces.updateInstruction(req.scope.id, key.replace(/^instructions\./, ''), { content });
            }
            return { values: req.values ?? {} };
        },
    }),
};

vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => mockClient,
    getSpaCocClientErrorMessage: (error: any, fallback: string) =>
        error instanceof Error ? error.rawMessage ?? error.message : fallback,
}));

// RepoSettingsTab routes through the clone registry: typed calls via
// getCocClientForWorkspace, raw fetches via requestForWorkspace. Delegate both to
// the existing mocks so all assertions keep working for the unregistered ws-1.
vi.mock('../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => mockClient,
    requestForWorkspace: (_wsId: string, path: string, options?: RequestInit) => mockFetchApi(path, options),
}));

vi.mock('../../../src/react/contexts/ToastContext', () => ({
    useGlobalToast: () => ({ addToast: mockToast }),
}));

vi.mock('../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [] }),
}));

vi.mock('../../../src/react/features/repo-settings/NotesSettingsSection', () => ({
    NotesSettingsSection: ({ workspaceId }: { workspaceId: string }) => (
        <div data-testid="notes-settings-section">Notes settings for {workspaceId}</div>
    ),
}));

vi.mock('../../../src/react/features/repo-settings/SyncSettingsSection', () => ({
    SyncSettingsSection: ({ workspaceId }: { workspaceId: string }) => (
        <div data-testid="sync-settings-section">Sync settings for {workspaceId}</div>
    ),
}));

vi.mock('../../../src/react/layout/DockedStatusFooter', () => ({
    DockedStatusFooter: () => <div data-testid="sidebar-status-actions" />,
}));

vi.mock('../../../src/react/features/repo-settings/RepoPreferencesSection', () => ({
    RepoPreferencesSection: ({ workspaceId }: { workspaceId: string }) => (
        <div data-testid="preferences-section-stub">Preferences for {workspaceId}</div>
    ),
}));

// Capture props passed to McpServersPanel for regression tests.
const capturedMcpPanelProps: Record<string, unknown>[] = [];
vi.mock('../../../src/react/features/skills/McpServersPanel', () => ({
    McpServersPanel: (props: Record<string, unknown>) => {
        capturedMcpPanelProps.push(props);
        return <div data-testid="mcp-servers-panel" data-workspace-id={props.workspaceId as string} />;
    },
}));

const repo = {
    workspace: { id: 'ws-1', rootPath: 'C:\\repo', color: '#ccc', description: '' },
    gitInfo: { branch: 'main', dirty: false, ahead: 0, behind: 0 },
    stats: { success: 0, failed: 0, running: 0 },
    workflows: [],
    taskCount: 0,
};

function makeRepo(workspaceId: string) {
    return {
        ...repo,
        workspace: {
            ...repo.workspace,
            id: workspaceId,
            rootPath: workspaceId === 'ws-1' ? repo.workspace.rootPath : '',
        },
    };
}

async function renderSettingsTab({
    workspaceId = 'ws-1',
    initialSection,
    dockStatusFooter,
    panel = false,
}: {
    workspaceId?: string;
    initialSection?: SettingsSection;
    dockStatusFooter?: boolean;
    panel?: boolean;
} = {}) {
    const { RepoSettingsTab } = await import(
        '../../../src/react/features/repo-settings/RepoSettingsTab'
    );
    const { AppProvider, useApp } = await import(
        '../../../src/react/contexts/AppContext'
    );
    const { WorkspaceSettingsProvider, WorkspaceSettingsSlot } = await import(
        '../../../src/react/features/repo-settings/WorkspaceSettingsHost'
    );

    function InitialSectionSetter() {
        const { dispatch } = useApp();
        useEffect(() => {
            if (initialSection) {
                dispatch({ type: 'SET_SETTINGS_SECTION', section: initialSection });
            }
        }, [dispatch, initialSection]);
        return null;
    }

    return render(
        <AppProvider>
            <InitialSectionSetter />
            {panel ? <WorkspaceSettingsProvider ownerKey={workspaceId}
                renderPage={() => <RepoSettingsTab workspaceId={workspaceId} repo={makeRepo(workspaceId) as any}
                    navigation="local" />}>
                <WorkspaceSettingsSlot ownerKey={workspaceId} />
            </WorkspaceSettingsProvider> : <RepoSettingsTab workspaceId={workspaceId} repo={makeRepo(workspaceId) as any} dockStatusFooter={dockStatusFooter} />}
        </AppProvider>
    );
}

describe('RepoSettingsTab skill expansion', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        location.hash = '';
        mockFetchApi.mockImplementation((url: string) => {
            if (url.includes('/processes')) return Promise.resolve({ processes: [] });
            if (url.includes('/workspaces/')) return Promise.resolve({});
            return Promise.resolve({});
        });
        mockClient.skills.listSkills.mockResolvedValue([
            { name: 'impl', description: 'Implements features', version: '2.0.0' },
        ]);
        mockClient.skills.getSkillSettings.mockResolvedValue({ disabledSkills: [], extraSkillFolders: [] });
        mockClient.skills.setSkillSettings.mockResolvedValue({});
        mockClient.skills.getSkill.mockRejectedValue(new Error('detail failed'));
        mockClient.skills.deleteSkill.mockResolvedValue(undefined);
        mockClient.skills.listBundledSkills.mockResolvedValue([]);
        mockClient.skills.getRepoSkillFolder.mockResolvedValue({ path: 'C:\\repo\\.github\\skills', skillCount: 1, accessible: true });
        mockClient.preferences.getRepo.mockResolvedValue({});
        mockClient.preferences.patchRepo.mockResolvedValue({});
        mockClient.preferences.getTaskSettings.mockResolvedValue({});
        mockClient.workspaces.getInstructions.mockResolvedValue({ base: null, ask: null, autopilot: null });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ base: null, ask: null, plan: null, autopilot: null }),
        }));
    });

    it('keeps an inline detail panel visible when the detail API rejects', async () => {
        await act(async () => { await renderSettingsTab(); });
        await waitFor(() => expect(screen.getByTestId('nav-item-skills')).toBeTruthy());

        await act(async () => {
            fireEvent.click(screen.getByTestId('nav-item-skills'));
        });
        await waitFor(() => expect(screen.getByTestId('skill-expand-impl')).toBeTruthy());

        await act(async () => {
            fireEvent.click(screen.getByTestId('skill-expand-impl'));
        });

        await waitFor(() => expect(mockClient.skills.getSkill).toHaveBeenCalledWith('ws-1', 'impl'));
        await waitFor(() => expect(screen.queryByTestId('skill-detail-loading')).toBeNull());
        expect(screen.getByTestId('skill-detail-panel')).toBeTruthy();
        expect(screen.getByTestId('skill-detail-version').textContent).toContain('v2.0.0');
    });

    it('shows the Notes nav item and opens Notes settings for normal repos', async () => {
        await act(async () => { await renderSettingsTab(); });
        await waitFor(() => expect(screen.getByTestId('nav-item-notes')).toBeTruthy());

        await act(async () => {
            fireEvent.click(screen.getByTestId('nav-item-notes'));
        });

        await waitFor(() => expect(screen.getByTestId('notes-settings-section')).toBeTruthy());
        expect(location.hash).toBe('#repos/ws-1/settings/notes');
    });

    it.each(['my_work', 'my_life'])('shows Notes nav item with sync settings for virtual workspace %s', async (workspaceId) => {
        await act(async () => { await renderSettingsTab({ workspaceId }); });
        await waitFor(() => expect(screen.getByTestId('settings-sidebar')).toBeTruthy());

        expect(screen.getByTestId('nav-item-notes')).toBeTruthy();
    });

    it.each(['my_work', 'my_life'])('shows sync settings section when Notes is selected for virtual workspace %s', async (workspaceId) => {
        location.hash = `#repos/${workspaceId}/settings/notes`;

        await act(async () => { await renderSettingsTab({ workspaceId, initialSection: 'notes' }); });

        await waitFor(() => expect(location.hash).toBe(`#repos/${workspaceId}/settings/notes`));
        expect(screen.getByTestId('nav-item-notes')).toBeTruthy();
        expect(screen.getByTestId('sync-settings-section')).toBeTruthy();
    });
});

describe('RepoSettingsTab redesigned sidebar', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        capturedMcpPanelProps.length = 0;
        location.hash = '';
        mockFetchApi.mockImplementation((url: string) => {
            if (url.includes('/processes')) return Promise.resolve({ processes: [] });
            if (url.includes('/workspaces/')) return Promise.resolve({});
            return Promise.resolve({});
        });
        mockClient.skills.listSkills.mockResolvedValue([]);
        mockClient.skills.getSkillSettings.mockResolvedValue({ disabledSkills: [], extraSkillFolders: [] });
        mockClient.skills.setSkillSettings.mockResolvedValue({});
        mockClient.skills.getSkill.mockResolvedValue(null);
        mockClient.skills.deleteSkill.mockResolvedValue(undefined);
        mockClient.skills.listBundledSkills.mockResolvedValue([]);
        mockClient.skills.getRepoSkillFolder.mockResolvedValue({ path: 'C:\\repo\\.github\\skills', skillCount: 0, accessible: true });
        mockClient.preferences.getRepo.mockResolvedValue({});
        mockClient.preferences.patchRepo.mockResolvedValue({});
        mockClient.preferences.getTaskSettings.mockResolvedValue({});
        mockClient.workspaces.getInstructions.mockResolvedValue({ base: null, ask: null, autopilot: null });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ base: null, ask: null, plan: null, autopilot: null }),
        }));
    });

    it.each([false, true])('keeps full page navigation, instruction draft and failed/successful save behavior (panel=%s)', async panel => {
        mockClient.workspaces.getInstructions.mockResolvedValue({ base: 'Saved instructions', ask: null, autopilot: null });
        mockClient.workspaces.updateInstruction.mockRejectedValueOnce(new Error('Save rejected')).mockResolvedValueOnce({});
        location.hash = '#repos/ws-1/chats';
        await act(async () => { await renderSettingsTab({ panel, initialSection: 'instructions' }); });
        for (const section of ['info', 'preferences', 'tasks', 'notes', 'language-servers', 'mcp', 'skills', 'llm-tools', 'instructions']) {
            expect(screen.getByTestId(`nav-item-${section}`)).toBeTruthy();
        }
        const input = await screen.findByTestId('instr-textarea-base');
        expect(input).toHaveValue('Saved instructions');
        fireEvent.change(input, { target: { value: 'x'.repeat(50 * 1024 + 1) } });
        expect(screen.getByText(/exceeds limit/)).toBeTruthy();
        fireEvent.change(input, { target: { value: 'Pending instructions' } });
        await act(async () => { fireEvent.click(screen.getByTestId('instr-save-base')); });
        expect(mockToast).toHaveBeenCalledWith('Save rejected', 'error');
        expect(input).toHaveValue('Pending instructions');
        expect(screen.getByTestId('instr-save-base')).not.toBeDisabled();
        await act(async () => { fireEvent.click(screen.getByTestId('instr-save-base')); });
        expect(mockToast).toHaveBeenCalledWith('Instructions saved', 'success');
        expect(mockClient.workspaces.updateInstruction).toHaveBeenLastCalledWith('ws-1', 'base', { content: 'Pending instructions' });
        await act(async () => { fireEvent.click(screen.getByTestId('nav-item-notes')); });
        expect(screen.getByTestId('notes-settings-section')).toBeTruthy();
        expect(location.hash).toBe(panel ? '#repos/ws-1/chats' : '#repos/ws-1/settings/notes');
    });

    it('renders Repository and Agent group labels in the sidebar', async () => {
        await act(async () => { await renderSettingsTab(); });
        await waitFor(() => expect(screen.getByTestId('settings-sidebar')).toBeTruthy());
        expect(screen.getByTestId('nav-group-repository')).toBeTruthy();
        expect(screen.getByTestId('nav-group-agent')).toBeTruthy();
        const repoGroup = screen.getByTestId('nav-group-repository');
        expect(repoGroup.textContent).toContain('Repository');
        const agentGroup = screen.getByTestId('nav-group-agent');
        expect(agentGroup.textContent).toContain('Agent');
    });

    it('filters sidebar items by query and shows an empty state when nothing matches', async () => {
        await act(async () => { await renderSettingsTab(); });
        const input = await screen.findByTestId('settings-filter-input') as HTMLInputElement;

        await act(async () => {
            fireEvent.change(input, { target: { value: 'mcp' } });
        });
        expect(screen.getByTestId('nav-item-mcp')).toBeTruthy();
        expect(screen.queryByTestId('nav-item-info')).toBeNull();
        expect(screen.queryByTestId('nav-item-preferences')).toBeNull();

        await act(async () => {
            fireEvent.change(input, { target: { value: 'zzzzz-no-match' } });
        });
        expect(screen.getByTestId('settings-filter-empty')).toBeTruthy();
        expect(screen.queryByTestId('nav-item-mcp')).toBeNull();

        await act(async () => {
            fireEvent.change(input, { target: { value: '' } });
        });
        expect(screen.getByTestId('nav-item-info')).toBeTruthy();
        expect(screen.getByTestId('nav-item-mcp')).toBeTruthy();
    });

    it('renders the Info section header with title and description', async () => {
        await act(async () => { await renderSettingsTab({ initialSection: 'info' }); });
        await waitFor(() => expect(screen.getByTestId('settings-section-title')).toBeTruthy());
        expect(screen.getByTestId('settings-section-title').textContent).toBe('Info');
        expect(screen.getByTestId('settings-section-description').textContent).toContain('Workspace metadata');
    });

    it.each(['skills', 'mcp'] as const)('lets the %s panel supply its own header', async (section) => {
        await act(async () => { await renderSettingsTab({ initialSection: section }); });
        await waitFor(() => expect(screen.getByTestId('settings-content-panel')).toBeTruthy());

        expect(screen.queryByTestId('settings-section-title')).toBeNull();
        expect(screen.queryByTestId('settings-section-description')).toBeNull();
    });

    it('renders the Info workspace, description, and activity cards with stat values', async () => {
        const repoWithStats = {
            ...makeRepo('ws-1'),
            stats: { success: 308, failed: 2, running: 1 },
            taskCount: 341,
        };

        const { RepoSettingsTab } = await import(
            '../../../src/react/features/repo-settings/RepoSettingsTab'
        );
        const { AppProvider } = await import(
            '../../../src/react/contexts/AppContext'
        );

        await act(async () => {
            render(
                <AppProvider>
                    <RepoSettingsTab workspaceId="ws-1" repo={repoWithStats as any} />
                </AppProvider>
            );
        });

        await waitFor(() => expect(screen.getByTestId('info-workspace-card')).toBeTruthy());
        expect(screen.getByTestId('info-description-card')).toBeTruthy();
        expect(screen.getByTestId('info-activity-card')).toBeTruthy();
        expect(screen.queryByTestId('info-stat-workflows')).toBeNull();
        expect(screen.getByTestId('info-stat-plans').textContent).toContain('341');
        expect(screen.getByTestId('info-stat-running').textContent).toContain('1');
        expect(screen.getByTestId('info-stat-completed').textContent).toContain('308');
        expect(screen.getByTestId('info-stat-failed').textContent).toContain('2');
    });

    // AC-03 regression: stat tiles in a single flex row left too little width each at
    // 375px, which cut the "Completed" label in half. They wrap
    // 2-up below `md` and go back to one row from `md` up.
    it('wraps the Info stat tiles 2-up on mobile and restores the single row on desktop', async () => {
        const repoWithStats = {
            ...makeRepo('ws-1'),
            stats: { success: 3, failed: 0, running: 1 },
            taskCount: 4,
        };

        const { RepoSettingsTab } = await import(
            '../../../src/react/features/repo-settings/RepoSettingsTab'
        );
        const { AppProvider } = await import(
            '../../../src/react/contexts/AppContext'
        );

        await act(async () => {
            render(
                <AppProvider>
                    <RepoSettingsTab workspaceId="ws-1" repo={repoWithStats as any} />
                </AppProvider>
            );
        });

        await waitFor(() => expect(screen.getByTestId('info-stat-plans')).toBeTruthy());
        const row = screen.getByTestId('info-stat-plans').parentElement!;
        expect(row.className).toContain('grid-cols-2');
        expect(row.className).toContain('md:flex');
        // The bare single-row flex is what clipped the labels.
        expect(row.className.split(/\s+/)).not.toContain('flex');
    });

    it('exposes refresh and copy header actions on the Info section only', async () => {
        await act(async () => { await renderSettingsTab({ initialSection: 'info' }); });
        await waitFor(() => expect(screen.getByTestId('settings-header-refresh')).toBeTruthy());
        expect(screen.getByTestId('settings-header-copy')).toBeTruthy();

        // Refresh re-issues the processes read.
        mockFetchApi.mockClear();
        mockClient.processes.list.mockClear();
        await act(async () => {
            fireEvent.click(screen.getByTestId('settings-header-refresh'));
        });
        expect(mockClient.processes.list).toHaveBeenCalledWith({ workspace: 'ws-1', limit: 10 });

        // Switching off Info hides the header actions.
        await act(async () => {
            fireEvent.click(screen.getByTestId('nav-item-preferences'));
        });
        expect(screen.queryByTestId('settings-header-refresh')).toBeNull();
        expect(screen.queryByTestId('settings-header-copy')).toBeNull();
    });

    it('reloads plans folder and branch status from the toolbar nonce', async () => {
        mockClient.preferences.getTaskSettings
            .mockResolvedValueOnce({ taskRootPath: '/old/plans' })
            .mockResolvedValue({ taskRootPath: '/new/plans' });
        mockClient.workspaces.gitInfo.mockResolvedValue({
            branch: 'main', dirty: false, ahead: 2, behind: 0, isGitRepo: true, remoteUrl: null,
        });
        const { RepoSettingsTab } = await import(
            '../../../src/react/features/repo-settings/RepoSettingsTab'
        );
        const { AppProvider } = await import(
            '../../../src/react/contexts/AppContext'
        );
        const { WorkspaceSettingsProvider, WorkspaceSettingsSlot } = await import(
            '../../../src/react/features/repo-settings/WorkspaceSettingsHost'
        );
        function Harness() {
            const [nonce, setNonce] = useState(0);
            return <AppProvider>
                <button type="button" onClick={() => setNonce(value => value + 1)}>Reload page</button>
                <WorkspaceSettingsProvider ownerKey="ws-1" renderPage={() => <RepoSettingsTab
                    workspaceId="ws-1" repo={makeRepo('ws-1') as any} navigation="local" />}>
                    <WorkspaceSettingsSlot ownerKey="ws-1" reloadNonce={nonce} />
                </WorkspaceSettingsProvider>
            </AppProvider>;
        }
        await act(async () => { render(<Harness />); });
        await waitFor(() => expect(screen.getByTestId('info-workspace-card').textContent).toContain('/old/plans'));
        expect(screen.getByTestId('info-workspace-card').textContent).toContain('synced');
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reload page' })); });
        await waitFor(() => expect(screen.getByTestId('info-workspace-card').textContent).toContain('/new/plans'));
        expect(screen.getByTestId('info-workspace-card').textContent).toContain('↑ 2 ahead');
        expect(mockClient.workspaces.gitInfo).toHaveBeenCalledWith('ws-1', { refresh: true });
    });

    it('passes workspaceId to McpServersPanel (regression: OAuth "not found in config")', async () => {
        await act(async () => { await renderSettingsTab({ workspaceId: 'ws-42' }); });

        await act(async () => {
            fireEvent.click(screen.getByTestId('nav-item-mcp'));
        });

        await waitFor(() => expect(screen.getByTestId('mcp-servers-panel')).toBeTruthy());
        const panel = screen.getByTestId('mcp-servers-panel');
        expect(panel.getAttribute('data-workspace-id')).toBe('ws-42');
        // Ensure the prop was explicitly forwarded in the last render of the panel.
        const lastProps = capturedMcpPanelProps[capturedMcpPanelProps.length - 1];
        expect(lastProps.workspaceId).toBe('ws-42');
    });

    it('does not render the docked status footer by default', async () => {
        await act(async () => { await renderSettingsTab(); });
        await waitFor(() => expect(screen.getByTestId('settings-sidebar')).toBeTruthy());

        expect(screen.queryByTestId('sidebar-status-actions')).toBeNull();
    });

    it('renders the docked status footer inside the settings sidebar when enabled', async () => {
        await act(async () => { await renderSettingsTab({ dockStatusFooter: true }); });
        const sidebar = await screen.findByTestId('settings-sidebar');

        expect(within(sidebar).getByTestId('sidebar-status-actions')).toBeTruthy();
    });
});
