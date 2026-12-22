/**
 * @vitest-environment jsdom
 *
 * Integration tests for the AdminPanel settings search (sidebar box) and the
 * registry-driven feature cards it searches. Covers: matching rows from every
 * section editable in place, term/key/section matching, the empty state,
 * clearing, keyboard entry, saving from results, and the guarantee that the
 * query never leaks into the save payload.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// ── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('@plusplusoneplusplus/forge', () => ({}));

const routing = vi.hoisted(() => ({ apiBase: '', selectedRepoId: null as string | null }));
const { addToast } = vi.hoisted(() => ({ addToast: vi.fn() }));

vi.mock('../../../../src/react/utils/config', () => ({
    DASHBOARD_CONFIG_UPDATED_EVENT: 'coc-dashboard-config-updated',
    getApiBase: () => routing.apiBase,
    isRalphEnabled: () => false,
    isServersEnabled: () => false,
    applyRuntimeConfigPatch: () => { },
}));

vi.mock('../../../../src/react/hooks/preferences/useDisplaySettings', () => ({
    invalidateDisplaySettings: vi.fn(),
}));

vi.mock('../../../../src/react/admin/SettingsCard', () => ({
    SettingsCard: ({ children, onSave, onCancel, dirty, ...props }: any) => (
        <div data-testid={props['data-testid']}>
            {props.title && <h3>{props.title}</h3>}
            {children}
            {onSave && <button onClick={onSave} disabled={!dirty}>Save</button>}
            {onCancel && <button onClick={onCancel}>Cancel</button>}
        </div>
    ),
}));

vi.mock('../../../../src/react/admin/ProviderTokensSection', () => ({
    ProviderTokensSection: () => null,
}));

vi.mock('../../../../src/react/admin/PromptsPanel', () => ({
    PromptsPanel: () => null,
}));


vi.mock('../../../../src/react/admin/StorageSection', () => ({
    default: () => null,
}));

// Minimal stateful admin sub-tab so sidebar rows (e.g. Connectors → Teams)
// actually switch pages.
const appState = vi.hoisted(() => ({ adminSubTab: 'settings', listeners: new Set<() => void>() }));
vi.mock('../../../../src/react/contexts/AppContext', async () => {
    const React = await import('react');
    return {
        useApp: () => {
            const [, rerender] = React.useReducer((n: number) => n + 1, 0);
            React.useEffect(() => {
                appState.listeners.add(rerender);
                return () => { appState.listeners.delete(rerender); };
            }, []);
            return {
                state: { activeAdminSubTab: appState.adminSubTab, selectedRepoId: routing.selectedRepoId },
                dispatch: (action: { type: string; tab?: string }) => {
                    if (action.type !== 'SET_ADMIN_SUB_TAB' || action.tab === appState.adminSubTab) return;
                    appState.adminSubTab = action.tab!;
                    for (const listener of appState.listeners) listener();
                },
            };
        },
    };
});

vi.mock('../../../../src/react/admin/TeamsConnectionCard', () => ({
    TeamsConnectionCard: () => <div data-testid="teams-connection-card" />,
}));

vi.mock('../../../../src/react/welcome/FeatureTip', () => ({
    FeatureTip: () => null,
}));

vi.mock('../../../../src/react/featureFlags', () => ({
    SHOW_WELCOME_TUTORIAL: false,
}));

vi.mock('../../../../src/react/ui', () => ({
    Card: ({ children, ...props }: any) => <div {...props}>{children}</div>,
    Button: ({ children, onClick, ...props }: any) => <button onClick={onClick} {...props}>{children}</button>,
    Spinner: () => <div>Loading...</div>,
    useToast: () => ({ toasts: [], addToast, removeToast: vi.fn() }),
    ToastContainer: () => null,
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
    routing.apiBase = '';
    routing.selectedRepoId = null;
    appState.adminSubTab = 'settings';
    if (typeof window !== 'undefined') {
        window.location.hash = '';
    }
});

import { AdminPanel } from '../../../../src/react/admin/AdminPanel';
import { getCocClientFor } from '../../../../src/react/api/cocClient';
import { resolveFeatureBadge } from '../../../../src/react/admin/FeatureSettingsCard';
import { ADMIN_SETTING_DEFINITIONS, getFeatureSettingTab } from '@plusplusoneplusplus/coc-shared/coc';

// ── Helpers ────────────────────────────────────────────────────────────────

function mockConfigResponse(overrides: Record<string, any> = {}) {
    return {
        ok: true,
        json: async () => ({
            resolved: {
                terminal: { enabled: true },
                myWork: { enabled: true },
                ...overrides,
            },
            sources: {},
        }),
    };
}

function mockPreferencesResponse() {
    return { ok: true, json: async () => ({ theme: 'auto' }) };
}

function mockStatsResponse() {
    return { ok: true, json: async () => ({ processCount: 0, totalBytes: 0 }) };
}

function defaultFetchImpl(url: string, opts?: any) {
    if (opts?.method === 'PUT' && url.includes('/admin/config')) {
        return Promise.resolve({ ok: true, json: async () => ({}) });
    }
    if (url.includes('/admin/config')) return Promise.resolve(mockConfigResponse());
    if (url.includes('/admin/data/stats')) return Promise.resolve(mockStatsResponse());
    if (url.endsWith('/workspaces')) return Promise.resolve({ ok: true, json: async () => ({ workspaces: [] }) });
    if (url.endsWith('/ic3-own-commands/status')) return Promise.resolve({
        ok: true, json: async () => ({ state: 'disabled', trouter: { state: 'disabled', error: null } }),
    });
    if (url.includes('/preferences')) return Promise.resolve(mockPreferencesResponse());
    return Promise.resolve({ ok: true, json: async () => ({}) });
}

async function search(query: string): Promise<void> {
    const input = await screen.findByTestId('admin-settings-search-input');
    // Wait for the config so result rows render (not the loading card).
    await screen.findByTestId('settings-subtab-ai');
    await waitFor(() => expect(screen.queryByText('Loading...')).toBeNull());
    fireEvent.change(input, { target: { value: query } });
}

function results() {
    return within(screen.getByTestId('admin-settings-search-results'));
}

function putPayloads(): Record<string, unknown>[] {
    return mockFetch.mock.calls
        .filter(([url, opts]: [string, any]) => opts?.method === 'PUT' && url.includes('/admin/config'))
        .map(([, opts]: [string, any]) => JSON.parse(opts.body));
}

async function gotoTeamsPage(): Promise<void> {
    fireEvent.click(await screen.findByTestId('admin-tab-messaging'));
    await screen.findByTestId('settings-tab-features-teams');
}

async function gotoFeaturesSubTab(): Promise<void> {
    await waitFor(() => expect(screen.getByTestId('settings-subtab-features')).toBeDefined());
    fireEvent.click(screen.getByTestId('settings-subtab-features'));
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('AdminPanel — Workspace Features search', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockFetch.mockImplementation(defaultFetchImpl);
    });

    afterEach(() => {
        cleanup();
    });

    it('lists only Features-tab rows on the Features card', async () => {
        render(<AdminPanel />);
        await gotoFeaturesSubTab();
        await waitFor(() => expect(screen.getByTestId('toggle-terminal-enabled')).toBeTruthy());
        expect(screen.getByTestId('settings-features')).toBeTruthy();
        expect(screen.queryByTestId('toggle-vim-navigation-enabled')).toBeNull();
    });

    it('saves the Teams message reaction toggle through admin config', async () => {
        render(<AdminPanel />);
        await gotoTeamsPage();
        const toggle = await screen.findByTestId('toggle-teams-message-reaction-enabled') as HTMLInputElement;
        expect(toggle.checked).toBe(false);
        fireEvent.click(toggle);
        const featuresSave = screen.getAllByText('Save').find(btn => btn.closest('[data-testid="settings-tab-features-teams"]'));
        fireEvent.click(featuresSave!);
        await waitFor(() => {
            const putCalls = mockFetch.mock.calls.filter(
                ([url, opts]: [string, any]) => opts?.method === 'PUT' && url.includes('/admin/config'),
            );
            expect(putCalls.length).toBe(1);
            expect(JSON.parse(putCalls[0][1].body)['features.teamsMessageReaction']).toBe(true);
        });
    });

    it('shows the Messages on/off card above the Teams connection and saves it', async () => {
        render(<AdminPanel />);
        await gotoTeamsPage();
        const card = await screen.findByTestId('admin-teams-messages-card');
        const teamsFeatures = screen.getByTestId('settings-tab-features-teams');
        expect(card.compareDocumentPosition(teamsFeatures) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        const toggle = within(card).getByTestId('toggle-teams-messages-enabled') as HTMLInputElement;
        expect(toggle.checked).toBe(true);
        fireEvent.click(toggle);
        fireEvent.click(within(card).getByRole('button', { name: 'Save' }));
        await waitFor(() => {
            expect(putPayloads()).toHaveLength(1);
            expect(putPayloads()[0]['features.teamsMessages']).toBe(false);
        });
    });

    it('retains compliance drafts and reports validation and server save errors on the Teams page', async () => {
        render(<AdminPanel />);
        await gotoTeamsPage();
        const section = within(screen.getByTestId('settings-tab-features-teams'));
        const toggle = section.getByRole('checkbox', { name: 'Outbound compliance check' });
        expect(section.queryByRole('textbox', { name: 'Compliance decision prompt' })).toBeNull();
        fireEvent.click(toggle);
        const prompt = section.getByRole('textbox', { name: 'Compliance decision prompt' });
        fireEvent.change(prompt, { target: { value: ' \n' } });
        fireEvent.click(section.getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.stringContaining('nonblank'), 'error'));
        expect(mockFetch.mock.calls.some(([, opts]) => opts?.method === 'PUT')).toBe(false);
        expect(prompt).toHaveProperty('value', ' \n');
        expect(toggle).toHaveProperty('checked', true);

        mockFetch.mockImplementation((url: string, opts?: RequestInit) =>
            url.includes('/admin/config') && opts?.method === 'PUT'
                ? Promise.resolve({
                    ok: false, status: 400,
                    json: async () => ({ error: 'Compliance policy save failed' }),
                })
                : defaultFetchImpl(url, opts));
        fireEvent.change(prompt, { target: { value: 'Allow public information.\nBlock private data.' } });
        fireEvent.click(section.getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.stringContaining('Compliance policy save failed'), 'error'));
        expect(prompt).toHaveProperty('value', 'Allow public information.\nBlock private data.');
        expect(toggle).toHaveProperty('checked', true);
        expect(section.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
        fireEvent.click(section.getByRole('button', { name: 'Cancel' }));
        expect(section.queryByRole('textbox', { name: 'Compliance decision prompt' })).toBeNull();
        expect(toggle).toHaveProperty('checked', false);
        fireEvent.click(toggle);
        expect(section.getByRole('textbox', { name: 'Compliance decision prompt' })).toHaveProperty('value', '');
    });

    it('loads an enabled Teams message reaction and saves disabling it', async () => {
        mockFetch.mockImplementation((url: string, opts?: any) =>
            url.includes('/admin/config') && opts?.method !== 'PUT'
                ? Promise.resolve(mockConfigResponse({ features: { teamsMessageReaction: true } }))
                : defaultFetchImpl(url, opts));
        render(<AdminPanel />);
        await gotoTeamsPage();
        const toggle = await screen.findByTestId('toggle-teams-message-reaction-enabled') as HTMLInputElement;
        expect(toggle.checked).toBe(true);
        fireEvent.click(toggle);
        const featuresSave = screen.getAllByText('Save').find(btn => btn.closest('[data-testid="settings-tab-features-teams"]'));
        fireEvent.click(featuresSave!);
        await waitFor(() => {
            const putCalls = mockFetch.mock.calls.filter(
                ([url, opts]: [string, any]) => opts?.method === 'PUT' && url.includes('/admin/config'),
            );
            expect(putCalls.length).toBe(1);
            expect(JSON.parse(putCalls[0][1].body)['features.teamsMessageReaction']).toBe(false);
        });
    });

    it('defaults omitted Teams answer relay on and saves the live opt-out through admin config', async () => {
        render(<AdminPanel />);
        await gotoTeamsPage();
        const toggle = await screen.findByTestId('toggle-teams-ai-answer-relay-enabled') as HTMLInputElement;
        expect(toggle.checked).toBe(true);
        const definition = ADMIN_SETTING_DEFINITIONS.find(def => def.key === 'features.teamsAiAnswerRelay')!;
        expect(resolveFeatureBadge(definition)).toBeUndefined();
        expect(screen.getByText(definition.ui!.hint)).toBeDefined();

        fireEvent.click(toggle);
        expect(toggle.checked).toBe(false);
        const featuresSave = screen.getAllByText('Save').find(btn => btn.closest('[data-testid="settings-tab-features-teams"]'));
        expect(featuresSave).toBeTruthy();
        fireEvent.click(featuresSave!);

        await waitFor(() => {
            const putCalls = mockFetch.mock.calls.filter(
                ([url, opts]: [string, any]) => opts?.method === 'PUT' && url.includes('/admin/config'),
            );
            expect(putCalls.length).toBe(1);
            expect(JSON.parse(putCalls[0][1].body)['features.teamsAiAnswerRelay']).toBe(false);
        });
    });

    it('preserves an explicit disabled Teams answer relay and saves enabling it', async () => {
        mockFetch.mockImplementation((url: string, opts?: any) =>
            url.includes('/admin/config') && opts?.method !== 'PUT'
                ? Promise.resolve(mockConfigResponse({ features: { teamsAiAnswerRelay: false } }))
                : defaultFetchImpl(url, opts));
        render(<AdminPanel />);
        await gotoTeamsPage();
        const toggle = await screen.findByTestId('toggle-teams-ai-answer-relay-enabled') as HTMLInputElement;
        expect(toggle.checked).toBe(false);

        fireEvent.click(toggle);
        expect(toggle.checked).toBe(true);
        const featuresSave = screen.getAllByText('Save').find(btn => btn.closest('[data-testid="settings-tab-features-teams"]'));
        expect(featuresSave).toBeTruthy();
        fireEvent.click(featuresSave!);

        await waitFor(() => {
            const putCalls = mockFetch.mock.calls.filter(
                ([url, opts]: [string, any]) => opts?.method === 'PUT' && url.includes('/admin/config'),
            );
            expect(putCalls.length).toBe(1);
            expect(JSON.parse(putCalls[0][1].body)['features.teamsAiAnswerRelay']).toBe(true);
        });
    });

    it('has no Sentinel settings tab', async () => {
        render(<AdminPanel />);
        await screen.findByTestId('settings-subtab-chat');
        expect(screen.queryByTestId('settings-subtab-sentinel')).toBeNull();
    });

    it('keeps pending Appearance edits when canceling or saving the Features card', async () => {
        render(<AdminPanel />);
        fireEvent.click(await screen.findByTestId('settings-subtab-appearance'));
        const vim = await screen.findByTestId('toggle-vim-navigation-enabled') as HTMLInputElement;
        fireEvent.click(vim);
        expect(vim.checked).toBe(true);

        await gotoFeaturesSubTab();
        const terminal = await screen.findByTestId('toggle-terminal-enabled') as HTMLInputElement;
        fireEvent.click(terminal);
        const card = screen.getByTestId('settings-features');
        fireEvent.click(Array.from(card.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!);
        expect(terminal.checked).toBe(true);

        fireEvent.click(terminal);
        fireEvent.click(Array.from(card.querySelectorAll('button')).find(b => b.textContent === 'Save')!);
        await waitFor(() => {
            const put = mockFetch.mock.calls.find(([url, opts]: [string, any]) =>
                opts?.method === 'PUT' && url.includes('/admin/config'));
            expect(put).toBeDefined();
            expect(JSON.parse(put![1].body)['vimNavigation.enabled']).toBeUndefined();
        });
        fireEvent.click(screen.getByTestId('settings-subtab-appearance'));
        expect((screen.getByTestId('toggle-vim-navigation-enabled') as HTMLInputElement).checked).toBe(true);
    });

});

describe('AdminPanel — settings search', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockFetch.mockImplementation(defaultFetchImpl);
    });

    afterEach(() => {
        cleanup();
    });

    it('shows a matching setting from another section as its real, editable control and saves it', async () => {
        render(<AdminPanel />);
        await search('vim');

        // Results replace the page: no page row stays highlighted, breadcrumb says Search.
        expect(screen.getByTestId('settings-subtab-appearance').getAttribute('aria-current')).toBeNull();
        expect(screen.getByText('Search settings')).toBeTruthy();
        const section = within(screen.getByTestId('admin-settings-search-section-appearance'));
        const toggle = section.getByTestId('toggle-vim-navigation-enabled') as HTMLInputElement;
        expect(screen.getAllByTestId('toggle-vim-navigation-enabled')).toHaveLength(1);
        // No "lives on another page" links anywhere.
        expect(screen.queryAllByRole('link')).toHaveLength(0);
        expect(within(screen.getByTestId('admin-settings-search-section-appearance')).getByText('Appearance')).toBeTruthy();

        fireEvent.click(toggle);
        expect(toggle.checked).toBe(true);
        fireEvent.click(within(screen.getByTestId('settings-tab-features-appearance')).getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(putPayloads()).toHaveLength(1));
        expect(putPayloads()[0]['vimNavigation.enabled']).toBe(true);
        expect(putPayloads()[0]).not.toHaveProperty('settingsQuery');
    });

    it('finds Teams and Browser page settings without leaving the search', async () => {
        render(<AdminPanel />);
        await search('answer relay');
        expect(within(screen.getByTestId('admin-settings-search-section-teams')).getByTestId('toggle-teams-ai-answer-relay-enabled')).toBeTruthy();
        expect(screen.queryByTestId('teams-connection-card')).toBeNull();

        const browserDef = ADMIN_SETTING_DEFINITIONS.find(def => def.ui && getFeatureSettingTab(def) === 'browser' && !def.ui.dependsOn)!;
        fireEvent.change(screen.getByTestId('admin-settings-search-input'), { target: { value: browserDef.ui!.label } });
        expect(within(screen.getByTestId('admin-settings-search-section-browser')).getByTestId(browserDef.ui!.testId)).toBeTruthy();
    });

    it('covers settings outside the registry cards (AI & Execution, Dreams)', async () => {
        render(<AdminPanel />);
        await search('parallel');
        expect(results().getByRole('spinbutton', { name: '' }).id).toBe('admin-config-parallel');

        fireEvent.change(screen.getByTestId('admin-settings-search-input'), { target: { value: 'idle check interval' } });
        expect(await screen.findByTestId('dreams-idle-check-interval-minutes')).toBeTruthy();
    });

    it('matches every term case-insensitively against label, hint and config key', async () => {
        render(<AdminPanel />);
        await search('SHELL ACCESS');
        expect(results().getByTestId('toggle-terminal-enabled')).toBeTruthy();
        expect(results().queryByTestId('toggle-mywork-enabled')).toBeNull();

        fireEvent.change(screen.getByTestId('admin-settings-search-input'), { target: { value: 'terminal.enabled' } });
        expect(results().getByTestId('toggle-terminal-enabled')).toBeTruthy();

        fireEvent.change(screen.getByTestId('admin-settings-search-input'), { target: { value: 'terminal zzzz' } });
        expect(results().queryByTestId('toggle-terminal-enabled')).toBeNull();
    });

    it('highlights matched text and reports the match count', async () => {
        render(<AdminPanel />);
        await search('vim');
        const marks = Array.from(screen.getByTestId('admin-settings-search-results').querySelectorAll('mark.ar-search-mark'));
        expect(marks.length).toBeGreaterThan(0);
        expect(marks.every(mark => mark.textContent!.toLowerCase() === 'vim')).toBe(true);
        const rows = screen.getByTestId('admin-settings-search-results').querySelectorAll('.ar-row').length;
        await waitFor(() => expect(screen.getByTestId('admin-settings-search-summary').textContent)
            .toBe(`${rows} ${rows === 1 ? 'setting matches' : 'settings match'} “vim”`));
    });

    it('lists pages by name or common words, and opens one', async () => {
        render(<AdminPanel />);
        await search('github');
        const pages = within(screen.getByTestId('admin-settings-search-pages'));
        expect(pages.getAllByRole('button').map(b => b.textContent)).toEqual(['◇ Accounts']);
        fireEvent.change(screen.getByTestId('admin-settings-search-input'), { target: { value: 'teams' } });
        fireEvent.click(within(screen.getByTestId('admin-settings-search-pages')).getByRole('button', { name: /Teams/ }));
        expect(screen.queryByTestId('admin-settings-search-results')).toBeNull();
        expect(await screen.findByTestId('settings-tab-features-teams')).toBeTruthy();
    });

    it('folds rare settings into Advanced on a page, but lists them directly in search', async () => {
        render(<AdminPanel />);
        fireEvent.click(await screen.findByTestId('settings-subtab-ai'));
        const row = await screen.findByTestId('toggle-cron-enabled');
        expect(row.closest('details')?.open).toBe(false);
        await search('cron');
        expect(results().getByTestId('toggle-cron-enabled').closest('details')).toBeNull();
    });

    it('shows the empty state when nothing matches', async () => {
        render(<AdminPanel />);
        await search('zzzznomatch');
        expect(screen.getByTestId('admin-settings-search-summary').textContent).toBe('No settings match “zzzznomatch”');
        expect(screen.getByTestId('admin-settings-search-results').querySelectorAll('.ar-row')).toHaveLength(0);
    });

    it('finds the server address by "port" or its number, not settings that only contain "port" mid-word', async () => {
        render(<AdminPanel />);
        await search('port');
        const server = screen.getByTestId('admin-settings-search-section-server');
        expect(Array.from(server.querySelectorAll('.ar-row .ar-name')).map(n => n.textContent)).toEqual(['Listening on']);
        const phones = screen.getByTestId('admin-settings-search-section-phones');
        expect(Array.from(phones.querySelectorAll('.ar-row .ar-name')).map(n => n.textContent)).toEqual(['Dedicated Dev Tunnel phone port Restart']);
        const names = Array.from(screen.getByTestId('admin-settings-search-results').querySelectorAll('.ar-row .ar-name')).map(n => n.textContent ?? '');
        expect(names.some(n => /transport|support/i.test(n))).toBe(false);

        fireEvent.change(screen.getByTestId('admin-settings-search-input'), { target: { value: '4000' } });
        expect(screen.getByTestId('admin-settings-search-section-server').querySelectorAll('.ar-row')).toHaveLength(1);
    });

    it('treats a whitespace-only query as no search', async () => {
        render(<AdminPanel />);
        await search('   ');
        expect(screen.queryByTestId('admin-settings-search-results')).toBeNull();
        expect(screen.getByTestId('settings-subtab-ai')).toBeTruthy();
    });

    it('clears with the clear button, Escape, or a sidebar navigation click', async () => {
        render(<AdminPanel />);
        await search('terminal');
        fireEvent.click(screen.getByTestId('admin-settings-search-clear'));
        expect(screen.queryByTestId('admin-settings-search-results')).toBeNull();

        const input = screen.getByTestId('admin-settings-search-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'terminal' } });
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(input.value).toBe('');
        expect(screen.queryByTestId('admin-settings-search-results')).toBeNull();

        fireEvent.change(input, { target: { value: 'terminal' } });
        fireEvent.click(screen.getByTestId('admin-tab-messaging'));
        expect(input.value).toBe('');
        expect(await screen.findByTestId('settings-tab-features-teams')).toBeTruthy();
    });

    it('focuses the search box when / is pressed outside a text field', async () => {
        render(<AdminPanel />);
        const input = await screen.findByTestId('admin-settings-search-input');
        fireEvent.keyDown(document.body, { key: '/' });
        expect(document.activeElement).toBe(input);
    });

    it('saves edits across sections with Ctrl+S from the results', async () => {
        render(<AdminPanel />);
        await search('terminal');
        fireEvent.click(results().getByTestId('toggle-terminal-enabled'));
        fireEvent.change(screen.getByTestId('admin-settings-search-input'), { target: { value: 'vim' } });
        fireEvent.click(results().getByTestId('toggle-vim-navigation-enabled'));
        fireEvent.keyDown(window, { key: 's', ctrlKey: true });
        await waitFor(() => expect(putPayloads()).toHaveLength(2));
        const merged = Object.assign({}, ...putPayloads());
        expect(merged['terminal.enabled']).toBe(false);
        expect(merged['vimNavigation.enabled']).toBe(true);
        for (const payload of putPayloads()) {
            for (const key of Object.keys(payload)) expect(ADMIN_SETTING_DEFINITIONS.some(def => def.key === key), key).toBe(true);
        }
    });
});
