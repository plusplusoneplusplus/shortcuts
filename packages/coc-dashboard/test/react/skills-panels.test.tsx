import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { SkillsBundledPanel } from '../../src/react/features/skills/SkillsBundledPanel';
import { SkillsConfigPanel } from '../../src/react/features/skills/SkillsConfigPanel';
import { SkillsInstalledPanel } from '../../src/react/features/skills/SkillsInstalledPanel';
import { resetSpaCocClientForTests } from '../../src/react/api/cocClient';
import { rpcFetch, type RpcHandler } from '../helpers/rpc-fetch';

/** The admin skill panels end to end over ExtensionService (global scope: no repo id). */

const SKILL = 'EXTENSION_KIND_SKILL';
const FOLDER = 'EXTENSION_KIND_SKILL_FOLDER';

let fetchMock: ReturnType<typeof rpcFetch>;

function serve(handlers: Record<string, RpcHandler>) {
    fetchMock = rpcFetch(Object.fromEntries(Object.entries(handlers).map(([m, h]) => [`ExtensionService/${m}`, h])));
    global.fetch = fetchMock as unknown as typeof fetch;
}
const calls = (method: string) => fetchMock.calls.filter(c => c.method === `ExtensionService/${method}`).map(c => c.body);

/** ListExtensions by kind: the skills and the skill folders. */
const listing = (skills: unknown[], folders: unknown[] = [], autoDetect = true): RpcHandler => req => (
    (req.kinds ?? []).includes(FOLDER) ? { extensions: folders, autoDetect } : { extensions: skills }
);

beforeEach(() => {
    vi.restoreAllMocks();
    resetSpaCocClientForTests();
});

describe('skills admin panels over ExtensionService', () => {
    it('loads bundled skills and installs the selected ones', async () => {
        serve({
            InstallExtension: req => (req.dryRun
                ? { extensions: [{ kind: SKILL, name: 'impl', description: 'Implement changes', path: 'impl' }] }
                : { results: [{ name: 'impl', action: 'INSTALL_ACTION_INSTALLED' }] }),
        });

        render(<SkillsBundledPanel />);

        const item = await screen.findByTestId('skills-bundled-item-impl');
        fireEvent.click(within(item).getByRole('checkbox'));
        fireEvent.click(screen.getByText('Install Selected (1)'));

        await waitFor(() => expect(calls('InstallExtension')).toContainEqual({ kind: SKILL, source: 'bundled', names: ['impl'], replace: true }));
        expect(calls('InstallExtension')[0]).toEqual({ kind: SKILL, source: 'bundled', dryRun: true });
    });

    it('scans a URL and installs the skills it found', async () => {
        const url = 'https://github.com/owner/repo';
        serve({
            InstallExtension: req => {
                if (!req.dryRun) {return { results: [{ name: 'review', action: 'INSTALL_ACTION_INSTALLED' }] };}
                return req.source === url
                    ? { extensions: [{ kind: SKILL, name: 'review', description: 'Review code', path: 'skills/review' }] }
                    : { extensions: [] };
            },
        });

        render(<SkillsBundledPanel />);
        await screen.findByText('GitHub URL');

        fireEvent.click(screen.getByText('GitHub URL'));
        fireEvent.change(screen.getByPlaceholderText('https://github.com/user/repo'), { target: { value: url } });
        fireEvent.click(screen.getByText('Scan'));

        await screen.findByText('review');
        fireEvent.click(screen.getByText('Install All'));

        await waitFor(() => expect(calls('InstallExtension')).toContainEqual({ kind: SKILL, source: url, names: ['review'], replace: true }));
        expect(calls('InstallExtension')).toContainEqual({ kind: SKILL, source: url, dryRun: true });
    });

    it('loads the global skill settings and turns a skill off', async () => {
        serve({
            ListExtensions: listing(
                [{ kind: SKILL, id: 'skill:legacy', name: 'legacy', globalSetting: 'EXTENSION_SETTING_OFF' }],
                [{ kind: FOLDER, origin: 'SKILL_ORIGIN_GLOBAL', path: 'C:\\data\\skills' }],
            ),
            UpdateExtension: () => ({}),
        });

        render(<SkillsConfigPanel />);

        // The managed directory, also listed in the search order.
        expect(await screen.findAllByText('C:\\data\\skills')).toHaveLength(2);
        fireEvent.change(screen.getByPlaceholderText('Skill name to disable…'), { target: { value: 'impl' } });
        fireEvent.click(screen.getByText('Disable'));

        // Only the change goes out: `legacy` stays off.
        await waitFor(() => expect(calls('UpdateExtension')).toEqual([
            { extension: { id: 'skill:impl', globalSetting: 'EXTENSION_SETTING_OFF' }, updateMask: 'globalSetting' },
        ]));
    });

    it('lists installed skills, toggles one off, shows its detail and deletes it', async () => {
        serve({
            ListExtensions: listing([{ kind: SKILL, id: 'skill:impl', name: 'impl', description: 'Implement changes', version: '1.0', installed: true }]),
            GetExtension: () => ({ extension: { kind: SKILL, id: 'skill:impl', name: 'impl', installed: true, body: 'Do implementation work' } }),
            UpdateExtension: () => ({}),
            DeleteExtension: () => ({}),
        });

        render(<SkillsInstalledPanel />);

        await screen.findByTestId('skills-installed-item-impl');
        fireEvent.click(screen.getByTestId('skills-installed-expand-impl'));
        await screen.findByText('Do implementation work');
        fireEvent.click(screen.getByTestId('skills-installed-toggle-impl'));
        fireEvent.click(screen.getByTestId('skills-installed-delete-btn-impl'));
        fireEvent.click(screen.getByTestId('skills-installed-delete-confirm-impl'));

        await waitFor(() => {
            expect(calls('UpdateExtension')).toContainEqual({ extension: { id: 'skill:impl', globalSetting: 'EXTENSION_SETTING_OFF' }, updateMask: 'globalSetting' });
            expect(calls('DeleteExtension')).toEqual([{ id: 'skill:impl' }]);
        });
        expect(calls('GetExtension')).toEqual([{ id: 'skill:impl' }]);
    });
});
