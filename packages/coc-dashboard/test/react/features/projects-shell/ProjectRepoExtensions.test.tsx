/**
 * Project settings > Skills and MCP: only the project repos' own skills and
 * MCP servers are listed, read with the project id as the repo.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ExtensionKind, SkillOrigin } from '@plusplusoneplusplus/coc-api';

const listExtensions = vi.fn();
vi.mock('../../../../src/react/api/rpc', async importOriginal => ({
    ...(await importOriginal<object>()),
    createRpcClient: () => ({ listExtensions: (...args: unknown[]) => listExtensions(...args) }),
}));

import { ProjectRepoExtensions, projectRepoMcpServers, projectRepoSkills } from '../../../../src/react/features/projects-shell/ProjectRepoExtensions';

const skill = (name: string, origin: SkillOrigin, extra: Record<string, unknown> = {}) =>
    ({ name, description: '', origin, installed: true, enabled: true, originRepoName: '', source: '', ...extra }) as any;
const mcp = (name: string, m: Record<string, unknown>, enabled = true) =>
    ({ name, enabled, mcp: { transport: 'stdio', command: '', args: [], url: '', effective: true, status: 'ok', overriddenBy: '', ...m } }) as any;

describe('projectRepoSkills', () => {
    it('keeps installed project-repo skills, by repo then name', () => {
        const out = projectRepoSkills([
            skill('impl', SkillOrigin.GLOBAL),
            skill('b', SkillOrigin.PROJECT_REPO, { originRepoName: 'web' }),
            skill('a', SkillOrigin.PROJECT_REPO, { originRepoName: 'web', enabled: false }),
            skill('z', SkillOrigin.PROJECT_REPO, { originRepoName: 'api' }),
            skill('gone', SkillOrigin.PROJECT_REPO, { originRepoName: 'api', installed: false }),
        ]);
        expect(out.map(s => `${s.repo}/${s.name}`)).toEqual(['api/z', 'web/a', 'web/b']);
        expect(out[1].enabled).toBe(false);
    });
});

describe('projectRepoMcpServers', () => {
    it('keeps member servers with their command or URL and why one is not used', () => {
        const out = projectRepoMcpServers([
            mcp('github', { source: 'global', transport: 'http', url: 'https://example/mcp' }),
            mcp('play', { source: 'member', command: 'npx', args: ['@playwright/mcp'], member: { workspaceId: 'w1', name: 'web' } }),
            mcp('docs', { source: 'member', transport: 'http', url: 'https://docs.example/mcp', member: { workspaceId: 'w0', name: 'api' } }, false),
            mcp('dup', { source: 'member', effective: false, overriddenBy: 'workspace', member: { workspaceId: 'w1', name: 'web' } }),
        ]);
        expect(out).toEqual([
            { name: 'docs', repo: 'api', detail: 'http · https://docs.example/mcp', note: 'Off' },
            { name: 'dup', repo: 'web', detail: 'stdio', note: 'Overridden by workspace' },
            { name: 'play', repo: 'web', detail: 'stdio · npx @playwright/mcp' },
        ]);
    });
});

describe('ProjectRepoExtensions', () => {
    beforeEach(() => {
        listExtensions.mockReset().mockImplementation(async (req: { kinds: ExtensionKind[] }) => ({
            extensions: req.kinds[0] === ExtensionKind.SKILL
                ? [skill('deploy', SkillOrigin.PROJECT_REPO, { originRepoName: 'web', description: 'Ship it.' }), skill('impl', SkillOrigin.GLOBAL)]
                : [],
        }));
    });

    it('lists the project repos skills and says when no repo has MCP servers', async () => {
        render(<ProjectRepoExtensions projectId="group-p" />);
        const rows = await screen.findAllByTestId('project-settings-skill');
        expect(rows).toHaveLength(1);
        expect(rows[0].textContent).toContain('deploy');
        expect(rows[0].textContent).toContain('Ship it.');
        expect(await screen.findByTestId('project-settings-mcp-empty')).toBeTruthy();
        expect(listExtensions).toHaveBeenCalledWith({ kinds: [ExtensionKind.SKILL], repoId: 'group-p' }, expect.anything());
        expect(listExtensions).toHaveBeenCalledWith({ kinds: [ExtensionKind.MCP_SERVER], repoId: 'group-p' }, expect.anything());
    });

    it('shows a read error in place of the list', async () => {
        listExtensions.mockReset().mockRejectedValue(new Error('boom'));
        render(<ProjectRepoExtensions projectId="group-p" />);
        expect((await screen.findAllByRole('alert')).length).toBe(2);
    });
});
