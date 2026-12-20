/**
 * Project settings > Skills and MCP: only the project's own skills and MCP
 * servers are listed, read with the project id as the repo, and they can be
 * added, switched on/off and removed there.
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
    ProjectRepoExtensions, parseEnvLines, projectMcpServers, projectSkills, splitCommandLine,
} from '../../../../src/react/features/projects-shell/ProjectRepoExtensions';

const skill = (name: string, origin: SkillOrigin, extra: Record<string, unknown> = {}) =>
    ({ name, description: '', origin, installed: true, enabled: true, originRepoName: '', source: '', ...extra }) as any;
const mcp = (name: string, m: Record<string, unknown>, enabled = true) =>
    ({ name, enabled, mcp: { transport: 'stdio', command: '', args: [], url: '', effective: true, status: 'ok', authStatus: '', overriddenBy: '', ...m } }) as any;

describe('projectSkills', () => {
    it('keeps only the project\'s own installed skills, by name', () => {
        const out = projectSkills([
            skill('impl', SkillOrigin.GLOBAL),
            skill('b', SkillOrigin.REPO),
            skill('a', SkillOrigin.REPO, { enabled: false }),
            skill('web', SkillOrigin.PROJECT_REPO, { originRepoName: 'web' }),
            skill('gone', SkillOrigin.REPO, { installed: false }),
        ]);
        expect(out).toEqual([{ name: 'a', description: '', enabled: false }, { name: 'b', description: '', enabled: true }]);
    });
});

describe('projectMcpServers', () => {
    it('keeps only the project\'s own servers with their command or URL and a note', () => {
        const out = projectMcpServers([
            mcp('github', { source: 'global', transport: 'http', url: 'https://example/mcp' }),
            mcp('play', { source: 'workspace', command: 'npx', args: ['@playwright/mcp'] }),
            mcp('docs', { source: 'workspace', transport: 'http', url: 'https://docs.example/mcp', status: 'auth' }),
            mcp('off', { source: 'workspace', command: 'x' }, false),
            mcp('member', { source: 'member', command: 'y' }),
        ]);
        expect(out).toEqual([
            { name: 'docs', enabled: true, needsSignIn: true, detail: 'http · https://docs.example/mcp', note: 'Needs sign-in' },
            { name: 'off', enabled: false, needsSignIn: false, detail: 'stdio · x' },
            { name: 'play', enabled: true, needsSignIn: false, detail: 'stdio · npx @playwright/mcp' },
        ]);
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
                ? [skill('deploy', SkillOrigin.REPO, { description: 'Ship it.' }), skill('impl', SkillOrigin.GLOBAL)]
                : [mcp('docs', { source: 'workspace', command: 'docs-mcp' })],
        }));
        rpc.updateExtension.mockResolvedValue({});
        rpc.deleteExtension.mockResolvedValue({});
        rpc.installExtension.mockResolvedValue({ results: [{ name: 'new-skill', action: InstallAction.INSTALLED, reason: '' }] });
    });

    it('lists the project\'s own skills and servers, read with the project id as the repo', async () => {
        render(<ProjectRepoExtensions projectId="group-p" />);
        const rows = await screen.findAllByTestId('project-settings-skill');
        expect(rows).toHaveLength(1);
        expect(rows[0].textContent).toContain('deploy');
        expect(rows[0].textContent).toContain('Ship it.');
        expect(await screen.findAllByTestId('project-settings-mcp-server')).toHaveLength(1);
        expect(rpc.listExtensions).toHaveBeenCalledWith({ kinds: [ExtensionKind.SKILL], repoId: 'group-p' }, expect.anything());
        expect(rpc.listExtensions).toHaveBeenCalledWith({ kinds: [ExtensionKind.MCP_SERVER], repoId: 'group-p' }, expect.anything());
    });

    it('switches a skill off with its repo setting and a server off with its enabled flag', async () => {
        render(<ProjectRepoExtensions projectId="group-p" />);
        fireEvent.click(await screen.findByTestId('project-settings-skill-switch'));
        await waitFor(() => expect(rpc.updateExtension).toHaveBeenCalledWith(expect.objectContaining({
            repoId: 'group-p',
            extension: expect.objectContaining({ id: 'skill:deploy', repoSetting: ExtensionSetting.OFF }),
            updateMask: expect.objectContaining({ paths: ['repo_setting'] }),
        })));
        fireEvent.click(await screen.findByTestId('project-settings-mcp-switch'));
        await waitFor(() => expect(rpc.updateExtension).toHaveBeenCalledWith(expect.objectContaining({
            repoId: 'group-p',
            extension: expect.objectContaining({ id: 'mcp:docs', enabled: false }),
            updateMask: expect.objectContaining({ paths: ['enabled'] }),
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
