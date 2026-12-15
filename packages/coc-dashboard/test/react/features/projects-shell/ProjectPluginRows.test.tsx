import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakePlugin, fakePluginsApi } from '../../../helpers/fake-plugins-api';

const mocks = vi.hoisted(() => ({
    fake: null as unknown as ReturnType<typeof import('../../../helpers/fake-plugins-api').fakePluginsApi>,
    baseUrls: [] as Array<string | undefined>,
}));
vi.mock('../../../../src/react/api/cocClient', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/api/cocClient')>(),
    getCocClientFor: (baseUrl?: string) => { mocks.baseUrls.push(baseUrl); return { options: { baseUrl } }; },
}));
vi.mock('../../../../src/react/admin/plugins/pluginsApi', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/admin/plugins/pluginsApi')>(),
    pluginsApi: () => mocks.fake.api,
}));

import { ProjectPluginRows } from '../../../../src/react/features/projects-shell/ProjectPluginRows';

const state = (projects: Record<string, Record<string, boolean>> = {}) => ({
    plugins: [fakePlugin('fmt@tools', 'fmt'), fakePlugin('review@tools', 'review')],
    marketplaces: [],
    enablement: { global: { 'review@tools': false }, projects, chats: {} },
    settings: { autoUpdate: false },
});

describe('ProjectPluginRows', () => {
    beforeEach(() => { mocks.baseUrls.length = 0; });

    it('shows each plugin with its project choice on the owning server and saves an override', async () => {
        mocks.fake = fakePluginsApi(state({ p1: { 'fmt@tools': false } }));
        await act(async () => { render(<ProjectPluginRows projectId="p1" baseUrl="https://remote.test" />); });
        expect(mocks.baseUrls).toContain('https://remote.test');
        expect(mocks.fake.api.list).toHaveBeenCalledWith({ projectId: 'p1' });
        const fmt = screen.getByTestId('project-settings-plugin-select-fmt@tools') as HTMLSelectElement;
        const review = screen.getByTestId('project-settings-plugin-select-review@tools') as HTMLSelectElement;
        expect(fmt.value).toBe('off');
        expect(review.value).toBe('default');
        expect(review.querySelector('option[value="default"]')?.textContent).toBe('Default (off)');
        await act(async () => { fireEvent.change(review, { target: { value: 'on' } }); });
        expect(mocks.fake.api.setEnabled).toHaveBeenCalledWith('review@tools', 'project', true, 'p1');
        expect((screen.getByTestId('project-settings-plugin-select-review@tools') as HTMLSelectElement).value).toBe('on');
    });

    it('clears the project override with Default', async () => {
        mocks.fake = fakePluginsApi(state({ p1: { 'fmt@tools': false } }));
        await act(async () => { render(<ProjectPluginRows projectId="p1" />); });
        await act(async () => { fireEvent.change(screen.getByTestId('project-settings-plugin-select-fmt@tools'), { target: { value: 'default' } }); });
        expect(mocks.fake.api.setEnabled).toHaveBeenCalledWith('fmt@tools', 'project', null, 'p1');
    });

    it('renders nothing while plugins are off on the server', async () => {
        mocks.fake = fakePluginsApi(state());
        mocks.fake.api.list.mockRejectedValue(new Error('off'));
        const { container } = await act(async () => render(<ProjectPluginRows projectId="p1" />));
        expect(container.textContent).toBe('');
    });

    it('points to Settings > Plugins when none are installed', async () => {
        mocks.fake = fakePluginsApi({ ...state(), plugins: [] });
        const { unmount } = await act(async () => render(<ProjectPluginRows projectId="p1" />));
        expect(screen.getByTestId('project-settings-plugins-empty').textContent).toContain('No plugins installed yet.');
        expect(screen.getByTestId('project-settings-plugins-manage').getAttribute('href')).toBe('#admin/plugins');
        unmount();
        await act(async () => { render(<ProjectPluginRows projectId="p1" baseUrl="https://remote.test" />); });
        expect(screen.queryByTestId('project-settings-plugins-manage')).toBeNull();
        expect(screen.getByTestId('project-settings-plugins-empty').textContent).toContain('server that owns this project');
    });
});
