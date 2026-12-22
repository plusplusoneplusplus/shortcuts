import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

describe('PluginsPanel', () => {
    const addToast = vi.fn();
    beforeEach(() => {
        mocks.fake = fakePluginsApi(state());
        mocks.listGlobalSkills.mockReset().mockResolvedValue([]);
        addToast.mockReset();
    });

    it('says where to turn plugins on when the server has them off', async () => {
        mocks.fake.api.list.mockRejectedValue(new ConnectError('plugins are turned off (plugins.enabled)', Code.FailedPrecondition));
        render(<PluginsPanel addToast={addToast} />);
        expect((await screen.findByTestId('plugins-disabled')).textContent).toContain('AI behavior > Advanced');
    });

    it('lists installed plugins with providers, components and an update, and turns one off globally', async () => {
        render(<PluginsPanel addToast={addToast} />);
        expect(await screen.findByTestId('plugins-view-installed')).toHaveTextContent('Installed (1)');
        expect(screen.getByTestId('plugins-installed-card').textContent).toContain('Each plugin is on for every chat');
        const row = await screen.findByTestId('plugin-row-fmt@tools');
        expect(row.textContent).toContain('v1.0.0 · tools');
        expect(screen.getByTestId('plugin-components').textContent).toContain('Claude and Copilot · 1 skill · 1 MCP server');
        expect(screen.getByTestId('plugin-runs-code')).toBeTruthy();
        expect(screen.getByTestId('plugin-update').textContent).toBe('Update to v1.1.0');
        await act(async () => { fireEvent.click(screen.getByTestId('plugin-toggle-fmt@tools')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('fmt turned off', 'success'));
        expect(mocks.fake.api.setEnabled).toHaveBeenCalledWith('fmt@tools', 'global', false);
    });

    it('turning a plugin back on clears the global override', async () => {
        mocks.fake = fakePluginsApi(state({ enablement: { global: { 'fmt@tools': false }, projects: {}, chats: {} } }));
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugin-row-fmt@tools');
        await act(async () => { fireEvent.click(screen.getByTestId('plugin-toggle-fmt@tools')); });
        expect(mocks.fake.api.setEnabled).toHaveBeenCalledWith('fmt@tools', 'global', null);
    });

    it('does not count the built-in Global entry as an installed plugin', async () => {
        mocks.fake = fakePluginsApi(state({ plugins: [fakePlugin('global@coc', 'Global', ['claude', 'copilot', 'codex'])] }));
        render(<PluginsPanel addToast={addToast} />);
        expect(await screen.findByTestId('plugins-view-installed')).toHaveTextContent('Installed (0)');
        expect(screen.getByTestId('plugins-installed-empty').textContent).toContain('No plugins yet.');
    });

    it('shows Global first, manages its skills and does not offer removal', async () => {
        const global = fakePlugin('global@coc', 'Global', ['claude', 'copilot', 'codex']);
        mocks.fake = fakePluginsApi(state({ plugins: [fmt, global] }));
        render(<PluginsPanel addToast={addToast} />);
        const card = await screen.findByTestId('global-skills-plugin');
        expect(card.nextElementSibling?.getAttribute('data-testid')).toBe('plugins-installed-card');
        expect(card.querySelector('[data-testid="plugin-remove"]')).toBeNull();
        await waitFor(() => expect(mocks.listGlobalSkills).toHaveBeenCalledWith(mocks.client));
        expect(within(card).queryByRole('link')).toBeNull();
        fireEvent.click(within(card).getByRole('button', { name: 'Manage skills' }));
        expect(screen.getByTestId('global-skills-content')).toBeTruthy();
        await act(async () => { fireEvent.click(within(card).getByRole('checkbox', { name: 'Global skills on' })); });
        expect(mocks.fake.api.setEnabled).toHaveBeenCalledWith('global@coc', 'global', false);
    });

    it('links the unreadable skill count to the first affected installed skill', async () => {
        const global = fakePlugin('global@coc', 'Global');
        mocks.fake = fakePluginsApi(state({ plugins: [global] }));
        mocks.listGlobalSkills.mockResolvedValue([
            { name: 'good' },
            { name: 'cloud skill', readError: 'dataless placeholder' },
            { name: 'offline', readError: 'EIO' },
        ]);
        render(<PluginsPanel addToast={addToast} />);
        const warning = await screen.findByRole('link', { name: "2 skills can't be read" });
        expect(warning).toHaveAttribute('href', '#skills/installed/cloud%20skill');
        expect(mocks.listGlobalSkills).toHaveBeenCalledWith(mocks.client);
        expect(mocks.fake.api.setEnabled).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Manage skills' }));
        expect(screen.getByRole('link', { name: "2 skills can't be read" })).toBeTruthy();
        mocks.listGlobalSkills.mockResolvedValue([{ name: 'offline', readError: 'EIO' }]);
        fireEvent.click(screen.getByRole('button', { name: 'Hide skills' }));
        expect(await screen.findByRole('link', { name: "1 skill can't be read" })).toHaveAttribute('href', '#skills/installed/offline');
    });

    it('closes the embedded list when following the warning', async () => {
        mocks.fake = fakePluginsApi(state({ plugins: [fakePlugin('global@coc', 'Global')] }));
        mocks.listGlobalSkills.mockResolvedValue([{ name: 'offline', readError: 'EIO' }]);
        render(<PluginsPanel addToast={addToast} />);
        const warning = await screen.findByRole('link', { name: "1 skill can't be read" });
        fireEvent.click(screen.getByRole('button', { name: 'Manage skills' }));
        fireEvent.click(warning);
        expect(screen.queryByTestId('global-skills-content')).toBeNull();
    });

    it('shows a skill list failure instead of implying all skills are readable', async () => {
        mocks.fake = fakePluginsApi(state({ plugins: [fakePlugin('global@coc', 'Global')] }));
        mocks.listGlobalSkills.mockRejectedValue(new Error('Skill list failed'));
        render(<PluginsPanel addToast={addToast} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('Skill list failed');
    });
    it('removes a plugin only after confirming', async () => {
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugin-row-fmt@tools');
        fireEvent.click(screen.getByTestId('plugin-remove'));
        expect(mocks.fake.api.remove).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(screen.getByTestId('plugin-remove-confirm')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('Removed fmt', 'success'));
        expect(mocks.fake.api.remove).toHaveBeenCalledWith('fmt@tools');
    });

    it('checks for updates and reports how many were found', async () => {
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugin-row-fmt@tools');
        await act(async () => { fireEvent.click(screen.getByTestId('plugins-check-updates')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('1 update available', 'success'));
    });

    it('adds a marketplace and shows which account read it', async () => {
        mocks.fake.api.addMarketplace.mockResolvedValue(tools);
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-panel');
        fireEvent.click(screen.getByTestId('plugins-view-marketplaces'));
        expect(screen.getByTestId('marketplace-row-tools').textContent).toContain('acme/plugins');
        expect(screen.getByTestId('marketplace-row-tools').textContent).toContain('read with me');
        fireEvent.change(screen.getByTestId('plugins-marketplace-input'), { target: { value: 'acme/private' } });
        await act(async () => { fireEvent.click(screen.getByTestId('plugins-marketplace-add')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('Added acme/private', 'success'));
        expect(mocks.fake.api.addMarketplace).toHaveBeenCalledWith('acme/private');
        expect((screen.getByTestId('plugins-marketplace-input') as HTMLInputElement).value).toBe('');
    });

    it('shows the server error when a private marketplace cannot be read', async () => {
        mocks.fake.api.addMarketplace.mockRejectedValue(new ConnectError('No connected account can read acme/secret', Code.FailedPrecondition));
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-panel');
        fireEvent.click(screen.getByTestId('plugins-view-marketplaces'));
        fireEvent.change(screen.getByTestId('plugins-marketplace-input'), { target: { value: 'acme/secret' } });
        await act(async () => { fireEvent.click(screen.getByTestId('plugins-marketplace-add')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.stringContaining('No connected account can read acme/secret'), 'error'));
        expect((screen.getByTestId('plugins-marketplace-input') as HTMLInputElement).value).toBe('acme/secret');
    });

    it('browses, searches and installs only after the trust confirmation', async () => {
        mocks.fake.api.catalog.mockResolvedValue({ plugins: [
            { id: 'fmt@tools', name: 'fmt', marketplace: 'tools', installed: true, supported: true },
            { id: 'review@tools', name: 'review', marketplace: 'tools', description: 'Reviews PRs', installed: false, supported: true },
            { id: 'npm-thing@tools', name: 'npm-thing', marketplace: 'tools', installed: false, supported: false },
        ] });
        mocks.fake.api.install.mockResolvedValue(fakePlugin('review@tools', 'review'));
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-panel');
        fireEvent.click(screen.getByTestId('plugins-view-browse'));
        await screen.findByTestId('catalog-row-review@tools');
        expect(screen.getByTestId('catalog-installed')).toBeTruthy();
        expect(screen.getByTestId('catalog-unsupported')).toBeTruthy();
        fireEvent.change(screen.getByTestId('plugins-search'), { target: { value: 'reviews' } });
        expect(screen.queryByTestId('catalog-row-fmt@tools')).toBeNull();
        fireEvent.click(screen.getByTestId('catalog-install'));
        expect(screen.getByTestId('plugins-install-confirm').textContent).toContain('Only install plugins you trust');
        expect(mocks.fake.api.install).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(screen.getByTestId('plugins-install-confirm-button')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('Installed review', 'success'));
        expect(mocks.fake.api.install).toHaveBeenCalledWith('review@tools');
        expect(screen.queryByTestId('plugins-install-confirm')).toBeNull();
    });

    it('opens the install confirm right under the clicked row and holds other installs until answered', async () => {
        mocks.fake.api.catalog.mockResolvedValue({ plugins: ['a', 'b', 'c'].map(n => ({ id: `${n}@tools`, name: n, marketplace: 'tools', installed: false, supported: true })) });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-panel');
        fireEvent.click(screen.getByTestId('plugins-view-browse'));
        const row = await screen.findByTestId('catalog-row-a@tools');
        fireEvent.click(row.querySelector('[data-testid="catalog-install"]')!);
        const confirm = screen.getByTestId('plugins-install-confirm');
        expect(row.nextElementSibling).toBe(confirm);
        expect(row.querySelector('[data-testid="catalog-install"]')).toBeNull();
        const others = screen.getAllByTestId('catalog-install') as HTMLButtonElement[];
        expect(others).toHaveLength(2);
        expect(others.every(b => b.disabled)).toBe(true);
        fireEvent.click(screen.getByTestId('plugins-install-cancel'));
        expect(screen.queryByTestId('plugins-install-confirm')).toBeNull();
        expect((screen.getAllByTestId('catalog-install') as HTMLButtonElement[]).every(b => !b.disabled)).toBe(true);
    });

    it('asks for a marketplace before browsing when none is added', async () => {
        mocks.fake = fakePluginsApi(state({ marketplaces: [], plugins: [] }));
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-installed-empty');
        fireEvent.click(screen.getByTestId('plugins-view-browse'));
        fireEvent.click(screen.getByTestId('plugins-browse-add-marketplace'));
        expect(screen.getByTestId('plugins-marketplaces-empty')).toBeTruthy();
    });

    it('offers the well-known marketplaces as one-click adds until they are added', async () => {
        mocks.fake = fakePluginsApi(state({ marketplaces: [], plugins: [] }));
        mocks.fake.api.addMarketplace.mockImplementation(async (source: string) => {
            mocks.fake.holder.state.marketplaces.push({ name: source.split('/')[1], source: `${source}#main`, plugins: 3 });
        });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-installed-empty');
        fireEvent.click(screen.getByTestId('plugins-view-browse'));
        const claude = screen.getByTestId('suggested-marketplace-anthropics/claude-plugins-official');
        expect(screen.getByTestId('suggested-marketplace-github/copilot-plugins')).toBeTruthy();
        await act(async () => { fireEvent.click(claude.querySelector('[data-testid="suggested-marketplace-add"]')!); });
        expect(mocks.fake.api.addMarketplace).toHaveBeenCalledWith('anthropics/claude-plugins-official');
        expect(addToast).toHaveBeenCalledWith('Added anthropics/claude-plugins-official', 'success');
        await screen.findByTestId('plugins-search');
        fireEvent.click(screen.getByTestId('plugins-view-marketplaces'));
        expect(screen.queryByTestId('suggested-marketplace-anthropics/claude-plugins-official')).toBeNull();
        expect(screen.getByTestId('suggested-marketplace-github/copilot-plugins')).toBeTruthy();
    });
});
