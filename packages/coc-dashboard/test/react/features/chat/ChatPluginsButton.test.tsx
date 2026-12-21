import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakePlugin, fakePluginsApi } from '../../../helpers/fake-plugins-api';

const mocks = vi.hoisted(() => ({ fake: null as unknown as ReturnType<typeof import('../../../helpers/fake-plugins-api').fakePluginsApi> }));
vi.mock('../../../../src/react/repos/cloneRouting', () => ({ useCocClient: () => ({ options: {} }) }));
vi.mock('../../../../src/react/admin/plugins/pluginsApi', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/admin/plugins/pluginsApi')>(),
    pluginsApi: () => mocks.fake.api,
}));

import { ChatPluginsButton } from '../../../../src/react/features/chat/ChatPluginsButton';

const state = () => ({
    plugins: [fakePlugin('fmt@tools', 'fmt'), fakePlugin('review@tools', 'review'), fakePlugin('cx@tools', 'cx', [])],
    marketplaces: [],
    enablement: { global: {}, projects: { ws1: { 'review@tools': false } }, chats: {} },
    settings: { autoUpdate: false },
});

describe('ChatPluginsButton', () => {
    beforeEach(() => { mocks.fake = fakePluginsApi(state()); });

    it('shows how many plugins are on for the chat and saves a chat override', async () => {
        await act(async () => { render(<ChatPluginsButton workspaceId="ws1" processId="c1" provider="claude" />); });
        expect(mocks.fake.api.list).toHaveBeenCalledWith({ projectId: 'ws1', chatId: 'c1' });
        expect(screen.getByTestId('chat-plugins-btn').textContent).toBe('1');
        fireEvent.click(screen.getByTestId('chat-plugins-btn'));
        expect(screen.queryByTestId('chat-plugin-cx@tools')).toBeNull();
        const review = screen.getByTestId('chat-plugin-select-review@tools') as HTMLSelectElement;
        expect(review.querySelector('option[value="default"]')?.textContent).toBe('Default (off)');
        await act(async () => { fireEvent.change(review, { target: { value: 'on' } }); });
        expect(mocks.fake.api.setEnabled).toHaveBeenCalledWith('review@tools', 'chat', true, 'c1', 'ws1');
        expect(screen.getByTestId('chat-plugins-btn').textContent).toBe('2');
    });

    it('lets Codex chats change Global skills', async () => {
        mocks.fake.holder.state.plugins.unshift(fakePlugin('global@coc', 'Global', ['claude', 'copilot', 'codex']));
        await act(async () => { render(<ChatPluginsButton workspaceId="ws1" processId="c1" provider="codex" />); });
        fireEvent.click(screen.getByTestId('chat-plugins-btn'));
        await act(async () => { fireEvent.change(screen.getByTestId('chat-plugin-select-global@coc'), { target: { value: 'off' } }); });
        expect(mocks.fake.api.setEnabled).toHaveBeenCalledWith('global@coc', 'chat', false, 'c1', 'ws1');
    });

    it('sends the remote sandbox workspace id with chat overrides', async () => {
        await act(async () => { render(<ChatPluginsButton workspaceId="remote:server:sandbox-test" processId="c1" provider="copilot" />); });
        expect(mocks.fake.api.list).toHaveBeenCalledWith({ projectId: 'sandbox-test', chatId: 'c1' });
        fireEvent.click(screen.getByTestId('chat-plugins-btn'));
        await act(async () => { fireEvent.change(screen.getByTestId('chat-plugin-select-fmt@tools'), { target: { value: 'off' } }); });
        expect(mocks.fake.api.setEnabled).toHaveBeenCalledWith('fmt@tools', 'chat', false, 'c1', 'sandbox-test');
    });

    it('stays hidden for other providers, before the chat exists, and when plugins are off', async () => {
        const other = await act(async () => render(<ChatPluginsButton workspaceId="ws1" processId="c1" provider="other" />));
        expect(other.container.textContent).toBe('');
        other.unmount();
        const fresh = await act(async () => render(<ChatPluginsButton workspaceId="ws1" processId={null} provider="claude" />));
        expect(fresh.container.textContent).toBe('');
        fresh.unmount();
        expect(mocks.fake.api.list).not.toHaveBeenCalled();
        mocks.fake.api.list.mockRejectedValue(new Error('off'));
        const off = await act(async () => render(<ChatPluginsButton workspaceId="ws1" processId="c1" provider="copilot" />));
        expect(off.container.textContent).toBe('');
    });
});
