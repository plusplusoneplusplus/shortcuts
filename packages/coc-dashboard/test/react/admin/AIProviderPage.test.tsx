/**
 * The AI Providers page with its real controller: what new chats use, the provider rows, installs, and the Claude and Codex proxies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { quotaList } from '../../helpers/provider-quota';

const mocks = vi.hoisted(() => ({
    updateServerConfig: vi.fn(),
    checkClaudeProxy: vi.fn(),
    fetchProviderQuota: vi.fn(),
    applyRuntimeConfigPatch: vi.fn(),
    api: { list: vi.fn(), sdkAvailability: vi.fn(), installProvider: vi.fn(), getProviderInstallStatus: vi.fn() },
}));
vi.mock('../../../src/react/api/settings', async original => ({ ...await original<object>(), updateServerConfig: mocks.updateServerConfig, checkClaudeProxy: mocks.checkClaudeProxy }));
vi.mock('../../../src/react/api/agentProviders', async original => ({ ...await original<object>(), agentProvidersApi: () => mocks.api }));
vi.mock('../../../src/react/shared/useAgentProvidersQuota', async original => ({ ...await original<object>(), fetchProviderQuota: mocks.fetchProviderQuota }));
vi.mock('../../../src/react/utils/config', async original => ({ ...await original<object>(), applyRuntimeConfigPatch: mocks.applyRuntimeConfigPatch }));

const { AIProviderPage } = await import('../../../src/react/admin/AIProviderPage');
const { useAdminProviderSettings } = await import('../../../src/react/admin/useAdminProviderSettings');

const addToast = vi.fn();

function Harness({ resolved }: { resolved: object }) {
    const providers = useAdminProviderSettings({ addToast, quotaActive: true });
    const { hydrate } = providers;
    useEffect(() => { hydrate(resolved); }, [hydrate, resolved]);
    return <AIProviderPage providers={providers} />;
}

const window5h = (left: number, extra: object = {}) => ({
    type: 'five_hour', unlimited: false, usedRequests: 100 - left * 100, entitlementRequests: 100,
    remainingPercentage: left, usageAllowedWithExhaustedQuota: false, overage: 0, resetDate: '', ...extra,
});

const ALL_ON = { defaultProvider: 'claude', claude: { enabled: true, baseUrl: '' }, codex: { enabled: true, baseUrl: '' }, freehand: { enabled: false } };

async function show(resolved: object = ALL_ON) {
    const view = render(<Harness resolved={resolved} />);
    await waitFor(() => expect(mocks.fetchProviderQuota).toHaveBeenCalled());
    await act(async () => { });
    return view;
}
const click = (testId: string) => act(async () => { fireEvent.click(screen.getByTestId(testId)); });
const saves = () => mocks.updateServerConfig.mock.calls.map(call => call[0]);

beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    mocks.updateServerConfig.mockResolvedValue({ restartRequired: false });
    mocks.fetchProviderQuota.mockResolvedValue(quotaList([]));
    mocks.api.sdkAvailability.mockResolvedValue({ claude: { available: true }, codex: { available: true }, freehand: { available: true } });
    mocks.api.list.mockResolvedValue({ providers: [{ id: 'claude', installStatus: 'installed' }, { id: 'codex', installStatus: 'installed' }] });
    mocks.api.installProvider.mockResolvedValue({ status: 'installing' });
});
afterEach(() => { vi.useRealTimers(); });

describe('what new chats use', () => {
    it('offers Automatic and the providers that are on, with the current one selected', async () => {
        await show();
        expect(screen.getAllByRole('radio').map(r => r.textContent)).toEqual(['✦Automatic', 'Claude', 'Copilot', 'Codex']);
        expect(screen.getByRole('radio', { name: 'Claude' })).toHaveAttribute('aria-checked', 'true');
        expect(screen.queryByTestId('auto-provider-routing')).toBeNull();
    });

    it('keeps a default that is turned off on screen, so it can be changed', async () => {
        await show({ ...ALL_ON, codex: { enabled: false }, defaultProvider: 'codex' });
        expect(screen.getByTestId('select-default-provider-codex')).toHaveAttribute('aria-checked', 'true');
    });

    it('saves a new choice at once and applies it to the open dashboard', async () => {
        await show();
        await click('select-default-provider-codex');
        expect(saves()).toEqual([{ defaultProvider: 'codex' }]);
        expect(mocks.applyRuntimeConfigPatch).toHaveBeenCalledWith(expect.objectContaining({ defaultProvider: 'codex', autoAgentProviderRoutingEnabled: false }));
        expect(screen.queryByTestId('aip-restart-note')).toBeNull();
    });

    it('does not save when the current choice is clicked again', async () => {
        await show();
        await click('select-default-provider-claude');
        expect(saves()).toEqual([]);
    });

    it('says what a restart still changes when the server asks for one', async () => {
        mocks.updateServerConfig.mockResolvedValue({ restartRequired: true });
        await show();
        await click('select-default-provider-codex');
        expect(screen.getByTestId('aip-restart-note')).toBeTruthy();
    });

    it('goes back to the saved choice when a save fails', async () => {
        mocks.updateServerConfig.mockRejectedValue(new Error('disk full'));
        await show();
        await click('select-default-provider-codex');
        expect(addToast).toHaveBeenCalledWith('disk full', 'error');
        expect(screen.getByTestId('select-default-provider-claude')).toHaveAttribute('aria-checked', 'true');
        expect(mocks.applyRuntimeConfigPatch).not.toHaveBeenCalled();
    });

    it('saves quick changes one after another, each with only what changed', async () => {
        let finishFirst!: (value: object) => void;
        mocks.updateServerConfig.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
        await show();
        await click('select-default-provider-codex');
        await click('toggle-freehand-enabled');
        expect(saves()).toEqual([{ defaultProvider: 'codex' }]);
        await act(async () => { finishFirst({ restartRequired: false }); });
        expect(saves()).toEqual([{ defaultProvider: 'codex' }, { 'freehand.enabled': true }]);
    });
});

describe('Automatic', () => {
    const AUTO = { ...ALL_ON, features: { autoAgentProviderRouting: true } };
    const lastRules = () => saves().at(-1)!['agentProviderRouting.auto'].rules;

    it('turns on from its tile and off when a provider is picked', async () => {
        await show();
        await click('select-default-provider-auto');
        expect(saves()).toEqual([{ 'features.autoAgentProviderRouting': true }]);
        expect(screen.getByTestId('auto-provider-routing')).toBeTruthy();
        await click('select-default-provider-claude');
        expect(saves().at(-1)).toEqual({ 'features.autoAgentProviderRouting': false });
        expect(screen.queryByTestId('auto-provider-routing')).toBeNull();
    });

    it('names the provider it would use now and why another is skipped', async () => {
        mocks.fetchProviderQuota.mockResolvedValue(quotaList([
            { id: 'claude', snapshots: [window5h(0.1)] },
            { id: 'codex', snapshots: [window5h(0.9)] },
        ]));
        await show(AUTO);
        expect(screen.getByTestId('auto-provider-preview')).toHaveTextContent("Right now that's Codex.");
        expect(screen.getByTestId('auto-provider-skipped-claude')).toHaveTextContent('10% left');
        expect(screen.queryByTestId('auto-provider-skipped-codex')).toBeNull();
    });

    it('says plainly when a provider reports no usage', async () => {
        mocks.fetchProviderQuota.mockResolvedValue(quotaList([{ id: 'codex', snapshots: [window5h(0.9)] }]));
        await show(AUTO);
        expect(screen.getByTestId('auto-provider-skipped-claude')).toHaveTextContent(/^Usage not reported$/);
    });

    it('marks a provider that is turned off', async () => {
        await show({ ...AUTO, codex: { enabled: false } });
        expect(screen.getByTestId('auto-provider-skipped-codex')).toHaveTextContent('Turned off below');
    });

    it('saves a limit when the box is left, not on every key', async () => {
        await show(AUTO);
        const box = screen.getByTestId('auto-provider-threshold-claude');
        fireEvent.change(box, { target: { value: '3' } });
        fireEvent.change(box, { target: { value: '35' } });
        expect(saves()).toEqual([]);
        await act(async () => { fireEvent.blur(box); });
        expect(saves()).toHaveLength(1);
        expect(lastRules()[0]).toMatchObject({ provider: 'claude', minimumRemainingPercent: 35 });
    });

    it('reorders, and keeps the weekly limit and Include behind More options', async () => {
        await show(AUTO);
        expect(screen.getByTestId('auto-provider-move-up-claude')).toBeDisabled();
        await click('auto-provider-move-down-claude');
        expect(lastRules().map((r: { provider: string }) => r.provider)).toEqual(['codex', 'claude', 'copilot']);

        expect(screen.queryByTestId('auto-provider-more-claude')).toBeNull();
        await click('auto-provider-more-toggle');
        await click('auto-provider-weekly-enabled-codex');
        expect(lastRules()[0].weeklyGuard.enabled).toBe(false);
        await click('auto-provider-rule-enabled-codex');
        expect(lastRules()[0].enabled).toBe(false);
        expect(screen.getByTestId('auto-provider-skipped-codex')).toHaveTextContent('Not included');
    });

    it('changes the provider used when none qualify', async () => {
        await show(AUTO);
        const select = screen.getByTestId('auto-provider-fallback');
        expect(within(select).getAllByRole('option').map(o => o.textContent)).toEqual(['Claude', 'Copilot', 'Codex']);
        await act(async () => { fireEvent.change(select, { target: { value: 'codex' } }); });
        expect(saves().at(-1)!['agentProviderRouting.auto'].fallbackProvider).toBe('codex');
    });
});

describe('provider rows', () => {
    it('turns a provider on and off, and Copilot has no switch', async () => {
        await show();
        await click('toggle-freehand-enabled');
        expect(saves()).toEqual([{ 'freehand.enabled': true }]);
        expect(within(screen.getByTestId('provider-row-copilot')).queryByRole('checkbox')).toBeNull();
    });

    it('moves new chats and the Automatic fallback to Copilot when their provider is turned off', async () => {
        await show({ ...ALL_ON, agentProviderRouting: { auto: { rules: [], fallbackProvider: 'claude' } } });
        await click('toggle-claude-enabled');
        expect(saves()).toEqual([{
            defaultProvider: 'copilot', 'claude.enabled': false,
            'agentProviderRouting.auto': expect.objectContaining({ fallbackProvider: 'copilot' }),
        }]);
        expect(screen.getByTestId('select-default-provider-copilot')).toHaveAttribute('aria-checked', 'true');
    });

    it('says when a provider is ready, off, or not working and why', async () => {
        mocks.api.sdkAvailability.mockResolvedValue({ claude: { available: true }, codex: { available: false, error: 'Run codex login' } });
        await show();
        expect(screen.getByTestId('provider-status-claude')).toHaveTextContent('Ready');
        expect(screen.getByTestId('provider-status-freehand')).toHaveTextContent('Off');
        expect(screen.getByTestId('provider-status-codex')).toHaveTextContent('Not ready');
        expect(screen.getByTestId('provider-problem-codex')).toHaveTextContent('Run codex login');
    });

    it('installs a provider and turns it on once it is there', async () => {
        mocks.api.list.mockResolvedValue({ providers: [{ id: 'claude', installStatus: 'installed' }, { id: 'codex', installStatus: 'not-installed' }] });
        mocks.api.getProviderInstallStatus.mockResolvedValue({ status: 'installed' });
        await show({ ...ALL_ON, codex: { enabled: false } });
        expect(screen.queryByTestId('toggle-codex-enabled')).toBeNull();
        expect(screen.getByTestId('install-note-codex')).toHaveTextContent('Installs the version this CoC ships with.');
        expect(screen.queryByTestId('provider-version-codex')).toBeNull();
        mocks.api.list.mockResolvedValue({ providers: [{ id: 'codex', installStatus: 'installed', toolVersion: '0.179.0' }] });
        vi.useFakeTimers();
        await click('btn-install-codex');
        expect(screen.getByTestId('provider-status-codex')).toHaveTextContent('Installing…');
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(mocks.api.installProvider).toHaveBeenCalledWith('codex');
        expect(saves()).toEqual([{ 'codex.enabled': true }]);
        // The version that now runs.
        expect(screen.getByTestId('provider-version-codex')).toHaveTextContent('Version 0.179.0');
        expect(screen.queryByTestId('install-note-codex')).toBeNull();
    });

    it('shows why an install failed and offers another try', async () => {
        mocks.api.list.mockResolvedValue({ providers: [{ id: 'codex', installStatus: 'not-installed' }] });
        mocks.api.installProvider.mockRejectedValue(new Error('npm not found'));
        await show();
        await click('btn-install-codex');
        expect(screen.getByTestId('provider-problem-codex')).toHaveTextContent('npm not found');
        expect(screen.getByTestId('btn-install-codex')).toHaveTextContent('Try again');
    });

    it('shows usage left on the row and the details when opened', async () => {
        mocks.fetchProviderQuota.mockResolvedValue(quotaList([
            { id: 'claude', snapshots: [window5h(0.62), window5h(0.81, { type: 'seven_day' })] },
            { id: 'copilot', snapshots: [window5h(0.9, { type: 'chat' }), window5h(0, { type: 'premium', overage: 7, usageAllowedWithExhaustedQuota: true })] },
            { id: 'codex', snapshots: [], error: 'Sign in to see usage' },
        ]));
        await show();
        expect(screen.getByTestId('provider-row-claude').textContent).toMatch(/5h62%Weekly81%/);
        // Copilot's pools aren't separate limits, so only the tightest shows.
        expect(screen.getByTestId('provider-row-copilot').textContent).toContain('Premium0%');
        expect(screen.getByTestId('provider-row-copilot').textContent).not.toContain('Chat');
        await click('provider-open-copilot');
        expect(screen.getByTestId('provider-row-copilot')).toHaveTextContent('100 of 100 used · Overage allowed (7 over)');
        await click('provider-open-codex');
        expect(screen.getByTestId('provider-row-codex')).toHaveTextContent('Sign in to see usage');
    });

    it('refreshes usage and readiness together, and reports a usage failure', async () => {
        await show();
        mocks.fetchProviderQuota.mockRejectedValue(new Error('timed out'));
        await click('btn-refresh-quota');
        expect(mocks.fetchProviderQuota).toHaveBeenLastCalledWith(expect.anything(), true);
        expect(mocks.api.sdkAvailability).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId('quota-error-banner')).toHaveTextContent('timed out');
    });

    it('links to the Models page instead of listing models', async () => {
        await show();
        await click('provider-open-codex');
        await click('provider-models-codex');
        expect(window.location.hash).toBe('#admin/models?provider=codex');
    });
});

describe('Claude connection', () => {
    const PROXY = 'http://127.0.0.1:8080';
    const type = (value: string) => fireEvent.change(screen.getByTestId('claude-proxy-url'), { target: { value } });

    it('starts on Anthropic with no address box', async () => {
        await show();
        await click('provider-open-claude');
        expect(screen.getByTestId('claude-connection-anthropic')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.queryByTestId('claude-proxy-url')).toBeNull();
    });

    it('saves a proxy address, and going back to Anthropic clears it', async () => {
        await show();
        await click('provider-open-claude');
        await click('claude-connection-proxy');
        expect(saves()).toEqual([]);
        type(` ${PROXY} `);
        await click('claude-proxy-save');
        expect(saves()).toEqual([{ 'claude.baseUrl': PROXY }]);
        expect(screen.getByTestId('provider-status-claude')).toHaveTextContent('Ready, through a proxy');
        expect(screen.getByTestId('claude-proxy-save')).toBeDisabled();

        await click('claude-connection-anthropic');
        expect(saves().at(-1)).toEqual({ 'claude.baseUrl': '' });
        expect(screen.getByTestId('provider-status-claude').textContent).toBe('Ready');
        // The address is still there if they switch back.
        await click('claude-connection-proxy');
        expect(screen.getByTestId('claude-proxy-url')).toHaveValue(PROXY);
    });

    it('explains a bad address and does not save it, even with Ctrl+S', async () => {
        await show();
        await click('provider-open-claude');
        await click('claude-connection-proxy');
        expect(screen.queryByTestId('claude-proxy-error')).toBeNull();
        type('localhost');
        expect(screen.getByTestId('claude-proxy-error')).toBeTruthy();
        expect(screen.getByTestId('claude-proxy-save')).toBeDisabled();
        const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true });
        await act(async () => { window.dispatchEvent(event); });
        expect(event.defaultPrevented).toBe(true);
        expect(saves()).toEqual([]);
        type(PROXY);
        await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true })); });
        expect(saves()).toEqual([{ 'claude.baseUrl': PROXY }]);
    });

    it('tests the typed address without saving it, and forgets the result when it changes', async () => {
        mocks.checkClaudeProxy.mockRejectedValueOnce(new Error('Nothing answered')).mockResolvedValueOnce(undefined);
        await show();
        await click('provider-open-claude');
        await click('claude-connection-proxy');
        expect(screen.getByTestId('claude-proxy-test')).toBeDisabled();
        type(PROXY);
        await click('claude-proxy-test');
        expect(mocks.checkClaudeProxy).toHaveBeenCalledWith(PROXY, expect.anything());
        expect(screen.getByTestId('claude-proxy-test-result')).toHaveTextContent('Nothing answered');
        type('http://127.0.0.1:9090');
        expect(screen.queryByTestId('claude-proxy-test-result')).toBeNull();
        await click('claude-proxy-test');
        expect(screen.getByTestId('claude-proxy-test-result')).toHaveTextContent('The proxy answered');
        expect(saves()).toEqual([]);
    });

    it('is hidden for a server without the setting', async () => {
        await show({ ...ALL_ON, claude: { enabled: true } });
        await click('provider-open-claude');
        expect(screen.queryByTestId('claude-connection-proxy')).toBeNull();
    });

    it.each([['https://proxy.example/base', true], ['http://localhost:8080', true], ['http://proxy.example', false], ['ftp://x', false]])(
        'uses the server\'s rule for %s', async (value, ok) => {
            await show();
            await click('provider-open-claude');
            await click('claude-connection-proxy');
            type(value);
            expect(screen.queryByTestId('claude-proxy-error') === null).toBe(ok);
        });
});

describe('Codex connection', () => {
    const type = (value: string) => fireEvent.change(screen.getByTestId('codex-proxy-url'), { target: { value } });

    it('saves its own address, apart from an unsaved Claude one', async () => {
        await show();
        await click('provider-open-claude');
        await click('claude-connection-proxy');
        fireEvent.change(screen.getByTestId('claude-proxy-url'), { target: { value: 'https://proxy.example' } });
        await click('provider-open-codex');
        expect(screen.getByTestId('codex-connection-openai')).toHaveAttribute('aria-pressed', 'true');
        await click('codex-connection-proxy');
        type('http://127.0.0.1:8080');
        await click('codex-proxy-save');
        expect(saves()).toEqual([{ 'codex.baseUrl': 'http://127.0.0.1:8080' }]);
        expect(screen.getByTestId('provider-status-codex')).toHaveTextContent('Ready, through a proxy');
        expect(screen.getByTestId('provider-status-claude').textContent).toBe('Ready');
        await click('codex-connection-openai');
        expect(saves().at(-1)).toEqual({ 'codex.baseUrl': '' });
    });

    it('takes only an address on this computer', async () => {
        await show();
        await click('provider-open-codex');
        await click('codex-connection-proxy');
        type('https://proxy.example');
        expect(screen.getByTestId('codex-proxy-error')).toHaveTextContent('on this computer');
        expect(screen.getByTestId('codex-proxy-save')).toBeDisabled();
    });

    it('is hidden for a server without the setting', async () => {
        await show({ ...ALL_ON, codex: { enabled: true } });
        await click('provider-open-codex');
        expect(screen.queryByTestId('codex-connection-proxy')).toBeNull();
    });
});
