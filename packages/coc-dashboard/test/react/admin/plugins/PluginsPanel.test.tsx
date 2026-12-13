import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CocApiError } from '@plusplusoneplusplus/coc-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginsPanel } from '../../../../src/react/admin/plugins/PluginsPanel';

const mocks = vi.hoisted(() => {
    const request = vi.fn();
    return { request, server: { client: { request: (...args: unknown[]) => request(...args) } } };
});
vi.mock('../../../../src/react/admin/adminTarget', () => ({
    useAdminServer: () => mocks.server,
}));

const components = { skills: ['fmt'], agents: [], commands: [], mcpServers: ['gh'], hooks: false, lspServers: false, bin: false };
const fmt = {
    id: 'fmt@tools', name: 'fmt', marketplace: 'tools', version: '1.0.0', installedAt: '', updatedAt: '',
    source: { kind: 'marketplace', path: 'plugins/fmt', sha: 'a'.repeat(40) },
    manifest: { name: 'fmt', description: 'Formats code', format: 'claude', components, providers: ['claude', 'copilot'] },
    update: { version: '1.1.0' },
};
const tools = { name: 'tools', source: { kind: 'github', host: 'github.com', owner: 'acme', repo: 'plugins' }, fetchedAt: '2026-12-13T00:00:00Z', fetchedWith: 'me', plugins: 2 };
const state = (over: object = {}) => ({
    plugins: [fmt], marketplaces: [tools], enablement: { global: {}, projects: {}, chats: {} }, settings: { autoUpdate: false }, ...over,
});

function route(handlers: Record<string, (body?: unknown) => unknown>) {
    mocks.request.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
        const key = `${options?.method ?? 'GET'} ${path}`;
        const handler = handlers[key];
        if (!handler) throw new Error(`unexpected ${key}`);
        return handler(options?.body);
    });
}

describe('PluginsPanel', () => {
    const addToast = vi.fn();
    beforeEach(() => { mocks.request.mockReset(); addToast.mockReset(); });

    it('says where to turn plugins on when the server answers 404', async () => {
        mocks.request.mockRejectedValue(new CocApiError({ status: 404, statusText: 'Not Found', url: '/api/plugins', message: 'Not found', body: { error: 'Not found' } }));
        render(<PluginsPanel addToast={addToast} />);
        expect((await screen.findByTestId('plugins-disabled')).textContent).toContain('Configure > Features');
    });

    it('lists installed plugins with providers, components and an update, and turns one off globally', async () => {
        let current = state();
        route({
            'GET /plugins': () => current,
            'PUT /plugins/fmt%40tools/enabled': body => { current = state({ enablement: { global: { 'fmt@tools': false }, projects: {}, chats: {} } }); return { ok: true, body }; },
        });
        render(<PluginsPanel addToast={addToast} />);
        const row = await screen.findByTestId('plugin-row-fmt@tools');
        expect(row.textContent).toContain('v1.0.0 · tools');
        expect(screen.getByTestId('plugin-components').textContent).toContain('Claude and Copilot · 1 skill · 1 MCP server');
        expect(screen.getByTestId('plugin-runs-code')).toBeTruthy();
        expect(screen.getByTestId('plugin-update').textContent).toBe('Update to v1.1.0');
        await act(async () => { fireEvent.click(screen.getByTestId('plugin-toggle-fmt@tools')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('fmt turned off', 'success'));
        expect(mocks.request).toHaveBeenCalledWith('/plugins/fmt%40tools/enabled', { method: 'PUT', body: { scope: 'global', enabled: false } });
    });

    it('turning a plugin back on clears the global override', async () => {
        route({
            'GET /plugins': () => state({ enablement: { global: { 'fmt@tools': false }, projects: {}, chats: {} } }),
            'PUT /plugins/fmt%40tools/enabled': () => ({ ok: true }),
        });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugin-row-fmt@tools');
        await act(async () => { fireEvent.click(screen.getByTestId('plugin-toggle-fmt@tools')); });
        expect(mocks.request).toHaveBeenCalledWith('/plugins/fmt%40tools/enabled', { method: 'PUT', body: { scope: 'global', enabled: null } });
    });

    it('removes a plugin only after confirming', async () => {
        route({ 'GET /plugins': () => state(), 'DELETE /plugins/fmt%40tools': () => ({ ok: true }) });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugin-row-fmt@tools');
        fireEvent.click(screen.getByTestId('plugin-remove'));
        expect(mocks.request).not.toHaveBeenCalledWith('/plugins/fmt%40tools', { method: 'DELETE' });
        await act(async () => { fireEvent.click(screen.getByTestId('plugin-remove-confirm')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('Removed fmt', 'success'));
    });

    it('checks for updates and reports how many were found', async () => {
        route({ 'GET /plugins': () => state(), 'POST /plugins/check-updates': () => ({ results: [{ id: 'fmt@tools', from: {}, to: {}, applied: false }] }) });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugin-row-fmt@tools');
        await act(async () => { fireEvent.click(screen.getByTestId('plugins-check-updates')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('1 update available', 'success'));
    });

    it('adds a marketplace and shows which account read it', async () => {
        route({ 'GET /plugins': () => state(), 'POST /plugins/marketplaces': () => tools });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-panel');
        fireEvent.click(screen.getByTestId('plugins-view-marketplaces'));
        expect(screen.getByTestId('marketplace-row-tools').textContent).toContain('acme/plugins');
        expect(screen.getByTestId('marketplace-row-tools').textContent).toContain('read with me');
        fireEvent.change(screen.getByTestId('plugins-marketplace-input'), { target: { value: 'acme/private' } });
        await act(async () => { fireEvent.click(screen.getByTestId('plugins-marketplace-add')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('Added acme/private', 'success'));
        expect(mocks.request).toHaveBeenCalledWith('/plugins/marketplaces', { method: 'POST', body: { source: 'acme/private' } });
        expect((screen.getByTestId('plugins-marketplace-input') as HTMLInputElement).value).toBe('');
    });

    it('shows the server error when a private marketplace cannot be read', async () => {
        route({
            'GET /plugins': () => state(),
            'POST /plugins/marketplaces': () => { throw new CocApiError({ status: 400, statusText: 'Bad Request', url: '/api/plugins/marketplaces', message: 'Bad request', body: { error: 'No connected account can read acme/secret' } }); },
        });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-panel');
        fireEvent.click(screen.getByTestId('plugins-view-marketplaces'));
        fireEvent.change(screen.getByTestId('plugins-marketplace-input'), { target: { value: 'acme/secret' } });
        await act(async () => { fireEvent.click(screen.getByTestId('plugins-marketplace-add')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('No connected account can read acme/secret', 'error'));
        expect((screen.getByTestId('plugins-marketplace-input') as HTMLInputElement).value).toBe('acme/secret');
    });

    it('browses, searches and installs only after the trust confirmation', async () => {
        const catalog = [
            { id: 'fmt@tools', name: 'fmt', marketplace: 'tools', installed: true, supported: true },
            { id: 'review@tools', name: 'review', marketplace: 'tools', description: 'Reviews PRs', installed: false, supported: true },
            { id: 'npm-thing@tools', name: 'npm-thing', marketplace: 'tools', installed: false, supported: false },
        ];
        route({
            'GET /plugins': () => state(),
            'GET /plugins/catalog': () => ({ plugins: catalog }),
            'POST /plugins/install': () => ({ ...fmt, id: 'review@tools', name: 'review' }),
        });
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
        expect(mocks.request).not.toHaveBeenCalledWith('/plugins/install', expect.anything());
        await act(async () => { fireEvent.click(screen.getByTestId('plugins-install-confirm-button')); });
        await waitFor(() => expect(addToast).toHaveBeenCalledWith('Installed review', 'success'));
        expect(mocks.request).toHaveBeenCalledWith('/plugins/install', { method: 'POST', body: { spec: 'review@tools' } });
        expect(screen.queryByTestId('plugins-install-confirm')).toBeNull();
    });

    it('opens the install confirm right under the clicked row and holds other installs until answered', async () => {
        const catalog = [
            { id: 'a@tools', name: 'a', marketplace: 'tools', installed: false, supported: true },
            { id: 'b@tools', name: 'b', marketplace: 'tools', installed: false, supported: true },
            { id: 'c@tools', name: 'c', marketplace: 'tools', installed: false, supported: true },
        ];
        route({ 'GET /plugins': () => state(), 'GET /plugins/catalog': () => ({ plugins: catalog }) });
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
        route({ 'GET /plugins': () => state({ marketplaces: [], plugins: [] }) });
        render(<PluginsPanel addToast={addToast} />);
        await screen.findByTestId('plugins-installed-empty');
        fireEvent.click(screen.getByTestId('plugins-view-browse'));
        fireEvent.click(screen.getByTestId('plugins-browse-add-marketplace'));
        expect(screen.getByTestId('plugins-marketplaces-empty')).toBeTruthy();
    });
});
