import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const request = vi.fn();
    return { request, client: { request: (...args: unknown[]) => request(...args) }, baseUrls: [] as Array<string | undefined> };
});
vi.mock('../../../../src/react/api/cocClient', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/api/cocClient')>(),
    getCocClientFor: (baseUrl?: string) => { mocks.baseUrls.push(baseUrl); return mocks.client; },
}));

import { ProjectPluginRows } from '../../../../src/react/features/projects-shell/ProjectPluginRows';

const plugin = (id: string, name: string) => ({
    id, name, marketplace: 'tools', installedAt: '', updatedAt: '', source: { kind: 'local' },
    manifest: { name, format: 'claude', components: { skills: [], agents: [], commands: [], mcpServers: [], hooks: false, lspServers: false, bin: false }, providers: ['claude', 'copilot'] },
});
const state = (projects: Record<string, Record<string, boolean>> = {}) => ({
    plugins: [plugin('fmt@tools', 'fmt'), plugin('review@tools', 'review')],
    marketplaces: [],
    enablement: { global: { 'review@tools': false }, projects, chats: {} },
    settings: { autoUpdate: false },
});

describe('ProjectPluginRows', () => {
    beforeEach(() => { mocks.request.mockReset(); mocks.baseUrls.length = 0; });

    it('shows each plugin with its project choice on the owning server and saves an override', async () => {
        let current = state({ p1: { 'fmt@tools': false } });
        mocks.request.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
            if (!options?.method) return current;
            current = state({ p1: { 'fmt@tools': false, 'review@tools': true } });
            return { ok: true };
        });
        await act(async () => { render(<ProjectPluginRows projectId="p1" baseUrl="https://remote.test" />); });
        expect(mocks.baseUrls).toContain('https://remote.test');
        const fmt = screen.getByTestId('project-settings-plugin-select-fmt@tools') as HTMLSelectElement;
        const review = screen.getByTestId('project-settings-plugin-select-review@tools') as HTMLSelectElement;
        expect(fmt.value).toBe('off');
        expect(review.value).toBe('default');
        expect(review.querySelector('option[value="default"]')?.textContent).toBe('Default (off)');
        await act(async () => { fireEvent.change(review, { target: { value: 'on' } }); });
        expect(mocks.request).toHaveBeenCalledWith('/plugins/review%40tools/enabled', { method: 'PUT', body: { scope: 'project', enabled: true, key: 'p1' } });
        expect((screen.getByTestId('project-settings-plugin-select-review@tools') as HTMLSelectElement).value).toBe('on');
    });

    it('clears the project override with Default', async () => {
        mocks.request.mockImplementation(async (_path: string, options?: { method?: string }) => (options?.method ? { ok: true } : state({ p1: { 'fmt@tools': false } })));
        await act(async () => { render(<ProjectPluginRows projectId="p1" />); });
        await act(async () => { fireEvent.change(screen.getByTestId('project-settings-plugin-select-fmt@tools'), { target: { value: 'default' } }); });
        expect(mocks.request).toHaveBeenCalledWith('/plugins/fmt%40tools/enabled', { method: 'PUT', body: { scope: 'project', enabled: null, key: 'p1' } });
    });

    it('renders nothing while plugins are off on the server or none are installed', async () => {
        mocks.request.mockRejectedValue(new Error('404'));
        const { container, unmount } = await act(async () => render(<ProjectPluginRows projectId="p1" />));
        expect(container.textContent).toBe('');
        unmount();
        mocks.request.mockReset();
        mocks.request.mockResolvedValue({ ...state(), plugins: [] });
        const second = await act(async () => render(<ProjectPluginRows projectId="p1" />));
        expect(second.container.textContent).toBe('');
    });
});
