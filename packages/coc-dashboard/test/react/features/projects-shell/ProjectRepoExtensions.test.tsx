/**
 * Project settings > Skills and MCP: the project's own skills and MCP servers
 * and its repos' ones are listed, read with the project id as the repo. The
 * project's own can be added, switched on/off and removed; a repo's can be
 * switched on/off for the project.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ExtensionKind, ExtensionSetting, InstallAction, SkillOrigin } from '@plusplusoneplusplus/coc-api';

const rpc = {
    listExtensions: vi.fn(),
    updateExtension: vi.fn(),
    deleteExtension: vi.fn(),
    installExtension: vi.fn(),
    createMcpAuthRequest: vi.fn(),
};
vi.mock('../../../../src/react/api/rpc', async importOriginal => ({
    ...(await importOriginal<object>()),
    createRpcClient: () => rpc,
}));

import {
    ProjectRepoExtensions, nextEnabledServers, parseEnvLines, projectMcpServers, projectSkills, splitCommandLine,
} from '../../../../src/react/features/projects-shell/ProjectRepoExtensions';

const skill = (name: string, origin: SkillOrigin, extra: Record<string, unknown> = {}) =>
    ({ name, description: '', origin, installed: true, enabled: true, originRepoName: '', source: '', ...extra }) as any;
const mcp = (name: string, m: Record<string, unknown>, enabled = true) =>
    ({ name, enabled, mcp: { transport: 'stdio', command: '', args: [], url: '', effective: true, status: 'ok', authStatus: '', overriddenBy: '', ...m } }) as any;

describe('projectSkills', () => {
    it('keeps the project\'s own installed skills, then its repos\' skills, by name', () => {
        const out = projectSkills([
            skill('impl', SkillOrigin.GLOBAL),
            skill('b', SkillOrigin.REPO),
            skill('a', SkillOrigin.REPO, { enabled: false }),
            skill('web', SkillOrigin.PROJECT_REPO, { originRepoName: 'web' }),
            skill('api', SkillOrigin.PROJECT_REPO, { originRepoName: 'app', enabled: false }),
            skill('gone', SkillOrigin.REPO, { installed: false }),
        ]);
        expect(out).toEqual([
            { name: 'a', description: '', enabled: false },
            { name: 'b', description: '', enabled: true },
            { name: 'api', description: '', enabled: false, repo: 'app' },
            { name: 'web', description: '', enabled: true, repo: 'web' },
        ]);
    });
});

describe('projectMcpServers', () => {
    it('keeps the project\'s own servers and its repos\' servers with their command or URL and a note', () => {
        const out = projectMcpServers([
            mcp('github', { source: 'global', transport: 'http', url: 'https://example/mcp' }),
            mcp('play', { source: 'workspace', command: 'npx', args: ['@playwright/mcp'] }),
            mcp('docs', { source: 'workspace', transport: 'http', url: 'https://docs.example/mcp', status: 'auth' }),
            mcp('off', { source: 'workspace', command: 'x' }, false),
            mcp('member', { source: 'member', command: 'y', member: { workspaceId: 'ws-web', name: 'web' } }),
            mcp('play', { source: 'member', command: 'z', effective: false, member: { workspaceId: 'ws-app', name: 'app' } }),
        ]);
        expect(out).toEqual([
            { name: 'docs', enabled: true, needsSignIn: true, detail: 'http · https://docs.example/mcp', note: 'Needs sign-in' },
            { name: 'off', enabled: false, needsSignIn: false, detail: 'stdio · x' },
            { name: 'play', enabled: true, needsSignIn: false, detail: 'stdio · npx @playwright/mcp' },
            { name: 'play', enabled: true, needsSignIn: false, detail: 'stdio · z', note: 'Project server used', repo: 'app' },
            { name: 'member', enabled: true, needsSignIn: false, detail: 'stdio · y', repo: 'web' },
        ]);
    });
});

describe('nextEnabledServers', () => {
    const all = ['a', 'b', 'c'];
    it('starts a list from every server when one is turned off', () => {
        expect(nextEnabledServers(undefined, all, 'b', false)).toEqual(['a', 'c']);
        expect(nextEnabledServers({ serversRestricted: false, enabledServers: [] }, all, 'b', false)).toEqual(['a', 'c']);
    });
    it('adds to and removes from a list, and drops a list that holds every server', () => {
        expect(nextEnabledServers({ serversRestricted: true, enabledServers: ['a'] }, all, 'c', false)).toEqual(['a']);
        expect(nextEnabledServers({ serversRestricted: true, enabledServers: ['a'] }, all, 'b', true)).toEqual(['a', 'b']);
        expect(nextEnabledServers({ serversRestricted: true, enabledServers: ['a', 'c'] }, all, 'b', true)).toBeUndefined();
    });
});

describe('form helpers', () => {
    it('splits a command line keeping quoted parts, and reads KEY=value lines', () => {
        expect(splitCommandLine('npx -y "@scope/a b" \'c d\'')).toEqual(['npx', '-y', '@scope/a b', 'c d']);
        expect(parseEnvLines('A=1\n\nB = x=y\nnoequals\n=bad')).toEqual({ A: '1', B: 'x=y' });
    });
});

describe('ProjectRepoExtensions', () => {
    beforeEach(() => {
        for (const fn of Object.values(rpc)) {fn.mockReset();}
        rpc.listExtensions.mockImplementation(async (req: { kinds: ExtensionKind[] }) => ({
            extensions: req.kinds[0] === ExtensionKind.SKILL
                ? [skill('deploy', SkillOrigin.REPO, { description: 'Ship it.' }), skill('impl', SkillOrigin.GLOBAL), skill('lint', SkillOrigin.PROJECT_REPO, { originRepoName: 'web' })]
                : [mcp('docs', { source: 'workspace', command: 'docs-mcp' }), mcp('gh', { source: 'global', command: 'gh-mcp' }), mcp('db', { source: 'member', command: 'db-mcp', member: { workspaceId: 'ws-web', name: 'web' } })],
            mcpPolicy: { serversRestricted: false, enabledServers: [], toolsRestricted: false, enabledTools: {} },
        }));
        rpc.updateExtension.mockResolvedValue({});
        rpc.deleteExtension.mockResolvedValue({});
        rpc.installExtension.mockResolvedValue({ results: [{ name: 'new-skill', action: InstallAction.INSTALLED, reason: '' }] });
    });

    it('lists the project\'s own and its repos\' skills and servers, read with the project id as the repo', async () => {
        render(<ProjectRepoExtensions projectId="group-p" />);
        const rows = await screen.findAllByTestId('project-settings-skill');
        expect(rows).toHaveLength(2);
        expect(rows[0].textContent).toContain('deploy');
        expect(rows[0].textContent).toContain('Ship it.');
        expect(rows[1].textContent).toContain('lint');
        expect(screen.getByTestId('project-settings-skill-repo').textContent).toBe('web');
        expect(screen.getAllByTestId('project-settings-skill-remove')).toHaveLength(1);
        const servers = await screen.findAllByTestId('project-settings-mcp-server');
        expect(servers).toHaveLength(2);
        expect(screen.getByTestId('project-settings-mcp-repo').textContent).toBe('web');
        expect(screen.getAllByTestId('project-settings-mcp-remove')).toHaveLength(1);
        expect(rpc.listExtensions).toHaveBeenCalledWith({ kinds: [ExtensionKind.SKILL], repoId: 'group-p' }, expect.anything());
        expect(rpc.listExtensions).toHaveBeenCalledWith({ kinds: [ExtensionKind.MCP_SERVER], repoId: 'group-p' }, expect.anything());
    });

    it('switches a skill off with its repo setting and a server off with its enabled flag', async () => {
        render(<ProjectRepoExtensions projectId="group-p" />);
        fireEvent.click((await screen.findAllByTestId('project-settings-skill-switch'))[0]);
        await waitFor(() => expect(rpc.updateExtension).toHaveBeenCalledWith(expect.objectContaining({
            repoId: 'group-p',
            extension: expect.objectContaining({ id: 'skill:deploy', repoSetting: ExtensionSetting.OFF }),
            updateMask: expect.objectContaining({ paths: ['repo_setting'] }),
        })));
        fireEvent.click((await screen.findAllByTestId('project-settings-mcp-switch'))[0]);
        await waitFor(() => expect(rpc.updateExtension).toHaveBeenCalledWith(expect.objectContaining({
            repoId: 'group-p',
            extension: expect.objectContaining({ id: 'mcp:docs', enabled: false }),
            updateMask: expect.objectContaining({ paths: ['enabled'] }),
        })));
    });

    it('switches a repo\'s skill off with its repo setting and a repo\'s server off in the project\'s server list', async () => {
        render(<ProjectRepoExtensions projectId="group-p" />);
        fireEvent.click((await screen.findAllByTestId('project-settings-skill-switch'))[1]);
        await waitFor(() => expect(rpc.updateExtension).toHaveBeenCalledWith(expect.objectContaining({
            repoId: 'group-p',
            extension: expect.objectContaining({ id: 'skill:lint', repoSetting: ExtensionSetting.OFF }),
        })));
        fireEvent.click((await screen.findAllByTestId('project-settings-mcp-switch'))[1]);
        await waitFor(() => expect(rpc.updateExtension).toHaveBeenCalledWith(expect.objectContaining({
            repoId: 'group-p',
            extension: { kind: ExtensionKind.MCP_SERVER, mcpPolicy: { serversRestricted: true, enabledServers: ['docs', 'gh'] } },
            updateMask: expect.objectContaining({ paths: ['mcp_policy.enabled_servers'] }),
        })));
    });

    it('adds a server to the project\'s own config and a skill to its folder', async () => {
        render(<ProjectRepoExtensions projectId="group-p" />);
        fireEvent.click(await screen.findByTestId('project-settings-add-server-btn'));
        fireEvent.change(screen.getByTestId('project-settings-add-server-name'), { target: { value: 'play' } });
        fireEvent.change(screen.getByTestId('project-settings-add-server-command'), { target: { value: 'npx -y @playwright/mcp' } });
        fireEvent.change(screen.getByTestId('project-settings-add-server-env'), { target: { value: 'TOKEN=abc' } });
        fireEvent.click(screen.getByTestId('project-settings-add-server-submit'));
        await waitFor(() => expect(rpc.installExtension).toHaveBeenCalledWith({
            kind: ExtensionKind.MCP_SERVER, repoId: 'group-p',
            extension: { name: 'play', mcp: { transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp'], env: { TOKEN: 'abc' }, source: 'workspace' } },
        }));
        await waitFor(() => expect(screen.queryByTestId('project-settings-add-server')).toBeNull());

        fireEvent.click(screen.getByTestId('project-settings-add-skill-btn'));
        fireEvent.change(screen.getByTestId('project-settings-add-skill-source'), { target: { value: 'https://github.com/o/r/tree/main/skills' } });
        fireEvent.click(screen.getByTestId('project-settings-add-skill-submit'));
        await waitFor(() => expect(rpc.installExtension).toHaveBeenCalledWith({
            kind: ExtensionKind.SKILL, source: 'https://github.com/o/r/tree/main/skills', repoId: 'group-p',
        }));
        expect((await screen.findByTestId('project-settings-extensions-notice')).textContent).toBe('Added new-skill.');
    });

    it('removes a project server and shows why an action failed', async () => {
        rpc.deleteExtension.mockRejectedValueOnce(new Error('nope'));
        render(<ProjectRepoExtensions projectId="group-p" />);
        fireEvent.click(await screen.findByTestId('project-settings-mcp-remove'));
        await waitFor(() => expect(rpc.deleteExtension).toHaveBeenCalledWith({ id: 'mcp:docs', repoId: 'group-p' }));
        expect((await screen.findByTestId('project-settings-extensions-error')).textContent).toContain('nope');
    });

    it('shows a read error in place of the list', async () => {
        rpc.listExtensions.mockReset().mockRejectedValue(new Error('boom'));
        render(<ProjectRepoExtensions projectId="group-p" />);
        expect((await screen.findAllByRole('alert')).length).toBe(2);
    });
});
