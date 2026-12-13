import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const request = vi.fn();
    return { request, client: { request: (...args: unknown[]) => request(...args) } };
});
vi.mock('../../../../src/react/repos/cloneRouting', () => ({
    useCocClient: () => mocks.client,
}));

import { ChatPluginsButton } from '../../../../src/react/features/chat/ChatPluginsButton';

const plugin = (id: string, name: string, providers: string[]) => ({
    id, name, marketplace: 'tools', installedAt: '', updatedAt: '', source: { kind: 'local' },
    manifest: { name, format: 'claude', components: { skills: [], agents: [], commands: [], mcpServers: [], hooks: false, lspServers: false, bin: false }, providers },
});
const state = (chats: Record<string, Record<string, boolean>> = {}) => ({
    plugins: [plugin('fmt@tools', 'fmt', ['claude', 'copilot']), plugin('review@tools', 'review', ['claude', 'copilot']), plugin('cx@tools', 'cx', [])],
    marketplaces: [],
    enablement: { global: {}, projects: { ws1: { 'review@tools': false } }, chats },
    settings: { autoUpdate: false },
});

describe('ChatPluginsButton', () => {
    beforeEach(() => { mocks.request.mockReset(); });

    it('shows how many plugins are on for the chat and saves a chat override', async () => {
        let current = state();
        mocks.request.mockImplementation(async (_path: string, options?: { method?: string }) => {
            if (!options?.method) return current;
            current = state({ c1: { 'review@tools': true } });
            return { ok: true };
        });
        await act(async () => { render(<ChatPluginsButton workspaceId="ws1" processId="c1" provider="claude" />); });
        expect(screen.getByTestId('chat-plugins-btn').textContent).toBe('1');
        fireEvent.click(screen.getByTestId('chat-plugins-btn'));
        expect(screen.queryByTestId('chat-plugin-cx@tools')).toBeNull();
        const review = screen.getByTestId('chat-plugin-select-review@tools') as HTMLSelectElement;
        expect(review.querySelector('option[value="default"]')?.textContent).toBe('Default (off)');
        await act(async () => { fireEvent.change(review, { target: { value: 'on' } }); });
        expect(mocks.request).toHaveBeenCalledWith('/plugins/review%40tools/enabled', { method: 'PUT', body: { scope: 'chat', enabled: true, key: 'c1' } });
        expect(screen.getByTestId('chat-plugins-btn').textContent).toBe('2');
    });

    it('stays hidden for other providers, before the chat exists, and when plugins are off', async () => {
        mocks.request.mockResolvedValue(state());
        const codex = await act(async () => render(<ChatPluginsButton workspaceId="ws1" processId="c1" provider="codex" />));
        expect(codex.container.textContent).toBe('');
        codex.unmount();
        const fresh = await act(async () => render(<ChatPluginsButton workspaceId="ws1" processId={null} provider="claude" />));
        expect(fresh.container.textContent).toBe('');
        fresh.unmount();
        expect(mocks.request).not.toHaveBeenCalled();
        mocks.request.mockRejectedValue(new Error('404'));
        const off = await act(async () => render(<ChatPluginsButton workspaceId="ws1" processId="c1" provider="copilot" />));
        expect(off.container.textContent).toBe('');
    });
});
