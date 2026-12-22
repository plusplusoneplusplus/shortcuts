import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { Code, ConnectError } from '@connectrpc/connect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakePlugin, fakePluginsApi, pluginComponents } from '../../../helpers/fake-plugins-api';

const mocks = vi.hoisted(() => ({
    fake: null as unknown as ReturnType<typeof import('../../../helpers/fake-plugins-api').fakePluginsApi>,
    client: { options: {} },
    listGlobalSkills: vi.fn(),
}));
vi.mock('../../../../src/react/admin/adminTarget', () => ({ useAdminServer: () => ({ client: mocks.client }) }));
vi.mock('../../../../src/react/admin/plugins/pluginsApi', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/admin/plugins/pluginsApi')>(),
    pluginsApi: () => mocks.fake.api,
}));
vi.mock('../../../../src/react/features/skills/SkillsView', () => ({ SkillsView: () => <div data-testid="global-skills-content" /> }));
vi.mock('../../../../src/react/features/skills/skillExtensions', () => ({ listGlobalSkills: mocks.listGlobalSkills }));

import { PluginsPanel } from '../../../../src/react/admin/plugins/PluginsPanel';

const fmt = fakePlugin('fmt@tools', 'fmt', ['claude', 'copilot'], {
    version: '1.0.0', description: 'Formats code', components: pluginComponents({ skills: ['fmt'], mcpServers: ['gh'] }), update: { version: '1.1.0' },
});
const tools = { name: 'tools', source: 'acme/plugins', fetchedAt: '2026-12-13T00:00:00Z', fetchedWith: 'me', plugins: 2 };
const state = (over: object = {}) => ({
    plugins: [fmt], marketplaces: [tools], enablement: { global: {}, projects: {}, chats: {} }, settings: { autoUpdate: false }, ...over,
});

const catalog = [
    { id: 'fmt@tools', name: 'fmt', marketplace: 'tools', installed: true, supported: true },
    { id: 'review@tools', name: 'review', marketplace: 'tools', description: 'Reviews PRs', category: 'Quality', installed: false, supported: true },
    { id: 'npm-thing@tools', name: 'npm-thing', marketplace: 'tools', installed: false, supported: false },
];

describe('PluginsPanel', () => {
    const addToast = vi.fn();
    const setup = async (over: object = {}) => {
        mocks.fake = fakePluginsApi(state(over));
        mocks.fake.api.catalog.mockResolvedValue({ plugins: catalog });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-panel');
        return mocks.fake.api;
    };
    const click = async (el: HTMLElement) => { await act(async () => { fireEvent.click(el); }); };
    const openMarketplaces = async () => {
        await click(screen.getByTestId('plugins-add'));
        await click(screen.getByTestId('plugins-add-marketplaces'));
    };
    beforeEach(() => {
        mocks.listGlobalSkills.mockReset().mockResolvedValue([]);
        addToast.mockReset();
    });

    it('says where to turn plugins on when the server has them off', async () => {
        mocks.fake = fakePluginsApi(state());
        mocks.fake.api.list.mockRejectedValue(new ConnectError('plugins are turned off (plugins.enabled)', Code.FailedPrecondition));
        render(<PluginsPanel addToast={addToast} />);
        expect((await screen.findByTestId('plugins-disabled')).textContent).toContain('AI behavior > Advanced');
    });

    it('opens on Browse and filters by search, marketplace and category', async () => {
        await setup({ marketplaces: [tools, { ...tools, name: 'other' }] });
        await screen.findByTestId('catalog-row-review@tools');
        expect(screen.getByTestId('plugins-browse-count')).toHaveTextContent('3 plugins');
        expect(screen.getByTestId('catalog-installed')).toBeTruthy();
        expect(screen.getByTestId('catalog-unsupported')).toBeTruthy();
        fireEvent.change(screen.getByTestId('plugins-search'), { target: { value: 'reviews' } });
        expect(screen.getByTestId('plugins-browse-count')).toHaveTextContent('1 plugin');
        fireEvent.change(screen.getByTestId('plugins-search'), { target: { value: '' } });
        fireEvent.change(screen.getByTestId('plugins-category-filter'), { target: { value: 'quality' } });
        expect(screen.queryByTestId('catalog-row-fmt@tools')).toBeNull();
        fireEvent.change(screen.getByTestId('plugins-marketplace-filter'), { target: { value: 'other' } });
        expect(screen.getByTestId('plugins-browse-count')).toHaveTextContent('No plugins match.');
    });

    it('shows long catalogs a page at a time', async () => {
        mocks.fake = fakePluginsApi(state());
        mocks.fake.api.catalog.mockResolvedValue({ plugins: Array.from({ length: 70 }, (_, i) => ({ id: `p${i}@tools`, name: `p${i}`, marketplace: 'tools', installed: false, supported: true })) });
        render(<PluginsPanel addToast={addToast} />);
        expect(await screen.findAllByTestId('catalog-install')).toHaveLength(60);
        await click(screen.getByTestId('plugins-show-more'));
        expect(screen.getAllByTestId('catalog-install')).toHaveLength(70);
    });

    it('shows what a plugin adds before installing it', async () => {
        const api = await setup();
        api.details.mockResolvedValue({ ...catalog[1], components: pluginComponents({ skills: ['review'], hooks: true }) });
        await click(await screen.findByTestId('catalog-install'));
        expect(api.install).not.toHaveBeenCalled();
        expect(screen.getByTestId('plugin-contents')).toHaveTextContent('SkillsreviewAlso runsHooks');
        expect(screen.getByTestId('plugin-trust-warning')).toHaveTextContent('This plugin runs code on this machine');
        api.install.mockImplementation(async () => { mocks.fake.holder.state.plugins.push(fakePlugin('review@tools', 'review')); });
        await click(screen.getByTestId('plugin-details-install'));
        expect(api.install).toHaveBeenCalledWith('review@tools');
        expect(addToast).toHaveBeenCalledWith('Installed review', 'success');
        expect(await screen.findByTestId('plugin-details-toggle')).toHaveAttribute('aria-checked', 'true');
        expect(screen.queryByTestId('plugin-details-install')).toBeNull();
    });

    it('still installs when the contents cannot be read, and retries reading them', async () => {
        const api = await setup();
        api.details.mockRejectedValueOnce(new ConnectError('GitHub returned HTTP 500', Code.Internal));
        await click(await screen.findByTestId('catalog-install'));
        expect(await screen.findByRole('alert')).toHaveTextContent('GitHub returned HTTP 500');
        expect(screen.getByTestId('plugin-details-install')).toBeEnabled();
        await click(screen.getByRole('button', { name: 'Retry' }));
        expect(api.details).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps the dialog open when an install fails', async () => {
        const api = await setup();
        api.install.mockRejectedValue(new ConnectError('No connected account can read acme/x', Code.FailedPrecondition));
        await click(await screen.findByTestId('catalog-install'));
        await click(screen.getByTestId('plugin-details-install'));
        expect(addToast).toHaveBeenCalledWith(expect.stringContaining('No connected account can read acme/x'), 'error');
        expect(screen.getByTestId('plugin-details-install')).toBeEnabled();
    });

    it('installs a plugin straight from a repo', async () => {
        const api = await setup();
        await click(screen.getByTestId('plugins-add'));
        await click(screen.getByTestId('plugins-add-install'));
        fireEvent.change(screen.getByTestId('plugins-install-source-input'), { target: { value: ' acme/solo:plugins/a ' } });
        await click(screen.getByTestId('plugins-install-source-button'));
        expect(api.install).toHaveBeenCalledWith('acme/solo:plugins/a');
        expect(screen.queryByTestId('plugins-install-source')).toBeNull();
        expect(screen.getByTestId('plugins-installed')).toBeTruthy();
    });

    it('lists installed plugins and turns one off globally, then back to the default', async () => {
        const api = await setup();
        expect(screen.getByTestId('plugins-view-installed')).toHaveTextContent('Installed (1)');
        expect(screen.getByTestId('plugins-updates-badge')).toHaveTextContent('1');
        await click(screen.getByTestId('plugins-view-installed'));
        const row = screen.getByTestId('plugin-row-fmt@tools');
        expect(row).toHaveTextContent('v1.0.0 · tools');
        expect(row).toHaveTextContent('1 skill · 1 MCP server');
        await click(screen.getByTestId('plugin-toggle-fmt@tools'));
        expect(api.setEnabled).toHaveBeenLastCalledWith('fmt@tools', 'global', false);
        expect(addToast).toHaveBeenCalledWith('fmt turned off', 'success');
        await click(screen.getByTestId('plugin-toggle-fmt@tools'));
        expect(api.setEnabled).toHaveBeenLastCalledWith('fmt@tools', 'global', null);
    });

    it('updates every safe plugin at once and shows one that adds code first', async () => {
        const risky = fakePlugin('risky@tools', 'risky', ['claude'], { update: { version: '2.0.0', needsConfirm: true } });
        const lint = fakePlugin('lint@tools', 'lint', ['claude'], { update: { version: '3.0.0' } });
        const api = await setup({ plugins: [fmt, risky, lint] });
        await click(screen.getByTestId('plugins-view-installed'));
        await click(screen.getByTestId('plugins-update-all'));
        expect(api.update.mock.calls.map(c => c[0])).toEqual(['fmt@tools', 'lint@tools']);
        expect(addToast).toHaveBeenCalledWith('Updated 2 plugins', 'success');
        await click(within(screen.getByTestId('plugin-row-risky@tools')).getByTestId('plugin-update'));
        expect(api.update).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId('plugin-trust-warning')).toHaveTextContent('This update adds hooks');
        await click(screen.getByTestId('plugin-details-update'));
        expect(api.update).toHaveBeenLastCalledWith('risky@tools');
    });

    it('checks for updates and reports how many were found', async () => {
        await setup();
        await click(screen.getByTestId('plugins-view-installed'));
        await click(screen.getByTestId('plugins-check-updates'));
        expect(addToast).toHaveBeenCalledWith('1 update available', 'success');
    });

    it('removes a plugin only after confirming', async () => {
        const api = await setup();
        await click(screen.getByTestId('plugins-view-installed'));
        await click(screen.getByTestId('plugin-menu'));
        await click(screen.getByTestId('plugin-menu-remove'));
        expect(api.remove).not.toHaveBeenCalled();
        await click(screen.getByTestId('plugin-remove-confirm'));
        expect(api.remove).toHaveBeenCalledWith('fmt@tools');
        expect(screen.getByTestId('plugins-installed-empty')).toBeTruthy();
    });

    it('adds, refreshes, auto-updates and removes marketplaces', async () => {
        const api = await setup();
        await openMarketplaces();
        const row = screen.getByTestId('marketplace-row-tools');
        expect(row).toHaveTextContent('acme/plugins');
        expect(row).toHaveTextContent('read with me');
        fireEvent.change(screen.getByTestId('plugins-marketplace-input'), { target: { value: 'acme/private' } });
        await click(screen.getByTestId('plugins-marketplace-add'));
        expect(api.addMarketplace).toHaveBeenCalledWith('acme/private');
        expect(screen.getByTestId('plugins-marketplace-input')).toHaveValue('');
        await click(screen.getByTestId('marketplace-refresh'));
        expect(api.refreshMarketplace).toHaveBeenCalledWith('tools');
        await click(screen.getByTestId('marketplace-auto-update'));
        expect(api.setMarketplaceAutoUpdate).toHaveBeenCalledWith('tools', true);
        await click(screen.getByTestId('plugins-auto-update'));
        expect(api.setAutoUpdate).toHaveBeenCalledWith(true);
        await click(screen.getByTestId('marketplace-remove'));
        expect(api.removeMarketplace).not.toHaveBeenCalled();
        await click(screen.getByTestId('marketplace-remove-confirm'));
        expect(api.removeMarketplace).toHaveBeenCalledWith('tools', true);
    });

    it('keeps the typed marketplace and shows the server error when it cannot be read', async () => {
        const api = await setup();
        api.addMarketplace.mockRejectedValue(new ConnectError('No connected account can read acme/secret', Code.FailedPrecondition));
        await openMarketplaces();
        fireEvent.change(screen.getByTestId('plugins-marketplace-input'), { target: { value: 'acme/secret' } });
        await click(screen.getByTestId('plugins-marketplace-add'));
        expect(addToast).toHaveBeenCalledWith(expect.stringContaining('No connected account can read acme/secret'), 'error');
        expect(screen.getByTestId('plugins-marketplace-input')).toHaveValue('acme/secret');
    });

    it('starts with one-click marketplaces and loads the catalog once one is added', async () => {
        const api = await setup({ marketplaces: [], plugins: [] });
        api.addMarketplace.mockImplementation(async (source: string) => {
            mocks.fake.holder.state.marketplaces.push({ name: source.split('/')[1], source: `${source}#main`, plugins: 3 });
        });
        const reads = api.catalog.mock.calls.length;
        await click(within(screen.getByTestId('suggested-marketplace-anthropics/claude-plugins-official')).getByTestId('suggested-marketplace-add'));
        expect(api.addMarketplace).toHaveBeenCalledWith('anthropics/claude-plugins-official');
        await screen.findByTestId('plugins-search');
        expect(api.catalog.mock.calls.length).toBeGreaterThan(reads);
        await openMarketplaces();
        expect(screen.queryByTestId('suggested-marketplace-anthropics/claude-plugins-official')).toBeNull();
        expect(screen.getByTestId('suggested-marketplace-github/copilot-plugins')).toBeTruthy();
    });

    it('retries a catalog that failed to load', async () => {
        mocks.fake = fakePluginsApi(state());
        mocks.fake.api.catalog.mockRejectedValueOnce(new Error('catalog down'));
        render(<PluginsPanel addToast={addToast} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('catalog down');
        await click(screen.getByRole('button', { name: 'Retry' }));
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps the built-in Global plugin on its own tab, with its skills and switch', async () => {
        mocks.listGlobalSkills.mockResolvedValue([{ name: 'good' }, { name: 'cloud skill', readError: 'dataless placeholder' }, { name: 'offline', readError: 'EIO' }]);
        const api = await setup({ plugins: [fakePlugin('global@coc', 'Global', ['claude', 'copilot', 'codex'])] });
        expect(screen.getByTestId('plugins-view-installed')).toHaveTextContent('Installed (0)');
        await click(screen.getByTestId('plugins-view-skills'));
        expect(screen.getByTestId('global-skills-content')).toBeTruthy();
        expect(screen.getByRole('link', { name: "2 skills can't be read" })).toHaveAttribute('href', '#skills/installed/cloud%20skill');
        await click(screen.getByRole('switch', { name: 'Global skills on' }));
        expect(api.setEnabled).toHaveBeenCalledWith('global@coc', 'global', false);
    });

    it('shows a skill list failure instead of implying all skills are readable', async () => {
        mocks.listGlobalSkills.mockRejectedValue(new Error('Skill list failed'));
        await setup({ plugins: [fakePlugin('global@coc', 'Global')] });
        await click(screen.getByTestId('plugins-view-skills'));
        expect(await screen.findByRole('alert')).toHaveTextContent('Skill list failed');
    });
});
