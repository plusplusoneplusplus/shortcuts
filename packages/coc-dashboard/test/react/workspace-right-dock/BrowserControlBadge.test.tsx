import { llmToolsOptions } from '../../helpers/rpc-fetch';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitServerChange } from '../../helpers/server-changes';
import { BrowserControlBadge } from '../../../src/react/shared/file-path/BrowserControlBadge';
import { clearBrowserControlActivities, finishBrowserControlActivity, startBrowserControlActivity } from '../../../src/react/shared/file-path/browser-control-activity';
import { _clearConfigCache, configCacheKey, invalidateConfig } from '../../../src/react/api/staticConfigCache';

const mocks = vi.hoisted(() => ({
    enabled: true, desktop: true, baseUrl: undefined as string | undefined,
    cancel: vi.fn(), getConfig: vi.fn(), remoteCancel: vi.fn(), remoteGetConfig: vi.fn(),
}));
vi.mock('../../../src/react/utils/config', () => ({
    DASHBOARD_CONFIG_UPDATED_EVENT: 'coc-dashboard-config-updated',
    isBrowserControlEnabled: () => mocks.enabled,
}));
vi.mock('../../../src/react/shared/file-path/browser-bridge', () => ({
    desktopBrowserBridge: () => mocks.desktop ? { control: {} } : null,
}));
vi.mock('../../../src/react/repos/cloneRouting', () => ({
    useCocClient: () => mocks.baseUrl ? remoteClient : client,
    useCloneBaseUrl: () => mocks.baseUrl,
}));
vi.mock('../../../src/react/api/cocClient', () => ({
    // The owner's client, by its baseUrl (the key its change signals are filed under).
    getSpaCocClient: () => client, getCocClientFor: (baseUrl?: string) => ({ ...remoteClient, options: { ...remoteClient.options, baseUrl } }),
}));
const client = { chatRpc: { stopChat: (req: { id: string }) => mocks.cancel(req.id) }, options: llmToolsOptions(ws => mocks.getConfig(ws)) };
const remoteClient = { chatRpc: { stopChat: (req: { id: string }) => mocks.remoteCancel(req.id) }, options: llmToolsOptions(ws => mocks.remoteGetConfig(ws)) };

beforeEach(() => {
    mocks.enabled = true;
    mocks.desktop = true;
    mocks.baseUrl = undefined;
    mocks.cancel.mockReset().mockResolvedValue(undefined);
    mocks.getConfig.mockReset().mockResolvedValue({ extensions: [{ name: 'browser' }], llmToolPolicy: { disabled: [] } });
    mocks.remoteCancel.mockReset().mockResolvedValue(undefined);
    mocks.remoteGetConfig.mockReset().mockResolvedValue({ extensions: [{ name: 'browser' }], llmToolPolicy: { disabled: [] } });
    _clearConfigCache();
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    clearBrowserControlActivities('workspace-a');
    clearBrowserControlActivities('workspace-b');
    clearBrowserControlActivities('workspace-a', mocks.baseUrl);
});

function start() {
    startBrowserControlActivity({ workspaceId: 'workspace-a', processId: 'process-a', tabId: 'workspace-a|tab-a' });
}
function mount() {
    return render(<BrowserControlBadge workspaceId="workspace-a" tabId="workspace-a|tab-a" routingRef={null} />);
}

describe('AI controlling badge', () => {
    it('supports remote desktop owners independently of page-origin flag and cancels only the owning host', async () => {
        const sourceBaseUrl = mocks.baseUrl = 'https://owner.example';
        mocks.enabled = false;
        start();
        startBrowserControlActivity({ workspaceId: 'workspace-a', processId: 'process-a', tabId: 'remote|tab-a', sourceBaseUrl });
        render(<BrowserControlBadge workspaceId="workspace-a" tabId="remote|tab-a" routingRef="remote-owner" />);
        fireEvent.click(await screen.findByRole('button', { name: 'Stop AI browser control' }));
        await waitFor(() => expect(mocks.remoteCancel).toHaveBeenCalledExactlyOnceWith('process-a'));
        expect(mocks.remoteGetConfig).toHaveBeenCalledWith('workspace-a');
        expect(mocks.cancel).not.toHaveBeenCalled();
    });

    it('hides when the remote effective registry disables the feature and refreshes only matching owner notifications', async () => {
        const sourceBaseUrl = mocks.baseUrl = 'https://owner.example';
        startBrowserControlActivity({ workspaceId: 'workspace-a', processId: 'process-a', tabId: 'remote|tab-a', sourceBaseUrl });
        render(<BrowserControlBadge workspaceId="workspace-a" tabId="remote|tab-a" routingRef="remote-owner" />);
        await screen.findByText('AI controlling');
        mocks.remoteGetConfig.mockResolvedValue({ extensions: [], llmToolPolicy: { disabled: [] } });
        const update = (baseUrl: string) => emitServerChange('config', [], [], baseUrl);
        await act(async () => update('https://other-owner.example'));
        expect(screen.getByText('AI controlling')).toBeTruthy();
        await act(async () => update(sourceBaseUrl));
        expect(screen.queryByText('AI controlling')).toBeNull();
    });

    it('logs a content-free config read failure and keeps the badge hidden', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mocks.getConfig.mockRejectedValue(new Error('private server diagnostic'));
        start();
        mount();
        await waitFor(() => expect(warn).toHaveBeenCalledExactlyOnceWith('Browser control availability lookup failed.'));
        expect(screen.queryByText('AI controlling')).toBeNull();
        expect(warn.mock.calls.flat().join(' ')).not.toContain('private server diagnostic');
    });

    it('appears only for the owning workspace/tab and remains until the turn finishes', async () => {
        start();
        const { rerender } = mount();
        await screen.findByText('AI controlling');
        expect(mocks.getConfig).toHaveBeenCalledWith('workspace-a');
        rerender(<BrowserControlBadge workspaceId="workspace-b" tabId="workspace-a|tab-a" routingRef={null} />);
        expect(screen.queryByText('AI controlling')).toBeNull();
        rerender(<BrowserControlBadge workspaceId="workspace-a" tabId="other-tab" routingRef={null} />);
        expect(screen.queryByText('AI controlling')).toBeNull();
        rerender(<BrowserControlBadge workspaceId="workspace-a" tabId="workspace-a|tab-a" routingRef={null} />);
        await screen.findByText('AI controlling');
        act(() => finishBrowserControlActivity('workspace-a', 'process-a'));
        expect(screen.queryByText('AI controlling')).toBeNull();
    });

    it('Stop cancels the controlling conversation through its owner client', async () => {
        start();
        mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Stop AI browser control' }));
        await waitFor(() => expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith('process-a'));
        await waitFor(() => expect(screen.queryByText('AI controlling')).toBeNull());
    });

    it('retains activity and offers retry when cancellation fails', async () => {
        mocks.cancel.mockRejectedValueOnce(new Error('unavailable'));
        start();
        mount();
        fireEvent.click(await screen.findByRole('button', { name: 'Stop AI browser control' }));
        await screen.findByRole('alert');
        expect(screen.getByText('AI controlling')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Stop AI browser control' }));
        await waitFor(() => expect(screen.queryByText('AI controlling')).toBeNull());
    });

    it.each(['feature', 'repo', 'desktop'])('hides when the %s gate is disabled', async gate => {
        if (gate === 'feature') mocks.enabled = false;
        if (gate === 'desktop') mocks.desktop = false;
        if (gate === 'repo') mocks.getConfig.mockResolvedValue({ extensions: [{ name: 'browser' }], llmToolPolicy: { disabled: ['browser'] } });
        start();
        mount();
        await act(async () => {});
        expect(screen.queryByText('AI controlling')).toBeNull();
    });

    it('reacts to live feature changes and existing repo tool cache invalidation', async () => {
        start();
        mount();
        await screen.findByText('AI controlling');
        act(() => {
            mocks.enabled = false;
            window.dispatchEvent(new Event('coc-dashboard-config-updated'));
        });
        expect(screen.queryByText('AI controlling')).toBeNull();
        act(() => {
            mocks.enabled = true;
            window.dispatchEvent(new Event('coc-dashboard-config-updated'));
        });
        await screen.findByText('AI controlling');
        mocks.getConfig.mockResolvedValue({ extensions: [{ name: 'browser' }], llmToolPolicy: { disabled: ['browser'] } });
        await act(async () => invalidateConfig(configCacheKey.llmToolsConfig('workspace-a')));
        expect(screen.queryByText('AI controlling')).toBeNull();
    });
});
