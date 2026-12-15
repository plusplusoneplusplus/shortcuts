// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, fireEvent, waitFor } from '@testing-library/react';
import { AppProvider } from '../../../src/react/contexts/AppContext';
import { AdminPanel } from '../../../src/react/admin/AdminPanel';

// AdminPanel pulls config + stats on mount; supply benign defaults so the
// component reaches its idle state quickly.
const mockFetch = vi.fn();

function jsonResponse(body: unknown) {
    return {
        ok: true,
        json: () => Promise.resolve(body),
        headers: new Headers(),
    } as Response;
}

// LogsView opens an SSE stream on mount. jsdom does not implement
// EventSource — supply a minimal stub so the component does not throw
// when it is rendered inside the embedded view tests.
class FakeEventSource {
    static instances: FakeEventSource[] = [];
    onerror: ((this: EventSource, ev: Event) => any) | null = null;
    onopen: ((this: EventSource, ev: Event) => any) | null = null;
    listeners: Record<string, Array<(e: MessageEvent) => void>> = {};
    constructor(public url: string) { FakeEventSource.instances.push(this); }
    addEventListener(type: string, fn: (e: MessageEvent) => void) {
        (this.listeners[type] ||= []).push(fn);
    }
    removeEventListener() { /* noop */ }
    close() { /* noop */ }
}

beforeEach(() => {
    vi.restoreAllMocks();
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(jsonResponse({}));
    global.fetch = mockFetch;
    (globalThis as any).EventSource = FakeEventSource;
    if (typeof window !== 'undefined') {
        window.location.hash = '';
    }
});

afterEach(() => {
    delete (window as any).__DASHBOARD_CONFIG__;
    delete (window as any).cocDesktop;
    if (typeof window !== 'undefined') {
        window.location.hash = '';
    }
});

function renderAdmin() {
    return render(
        <AppProvider>
            <AdminPanel />
        </AppProvider>,
    );
}

// The Server admin sub-tab renders a Runtime card that slices the commit hash
// from GET /admin/version. Supply a valid version so navigating there does not
// throw on `versionInfo.commit.slice(...)`.
function mockServerTabFetch() {
    mockFetch.mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/admin/version')) {
            return Promise.resolve(jsonResponse({ version: '1.2.3', commit: 'abcdef1234567' }));
        }
        return Promise.resolve(jsonResponse({}));
    });
}

function mockDreamsAdminConfig() {
    mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/admin/config') && init?.method === 'PUT') {
            return Promise.resolve(jsonResponse({ success: true }));
        }
        if (url.includes('/api/admin/config')) {
            return Promise.resolve(jsonResponse({
                resolved: {
                    dreams: {
                        enabled: false,
                        provider: 'claude',
                        model: 'claude-sonnet-4.6',
                        timeoutMs: 3_600_000,
                        idleCheckIntervalMs: 300_000,
                    },
                },
            }));
        }
        if (url.includes('/api/admin/dream-provider-activity')) {
            return Promise.resolve(jsonResponse({ items: [] }));
        }
        return Promise.resolve(jsonResponse({}));
    });
}

async function openDreamsAdminSettings() {
    await act(async () => { renderAdmin(); });
    await waitFor(() => expect(document.getElementById('dreams-admin-toggle')).toBeTruthy());

    await act(async () => {
        fireEvent.click(document.getElementById('dreams-admin-toggle')!);
    });

    await waitFor(() => expect(document.querySelector('[data-testid="dreams-admin-page"]')).toBeTruthy());
}

function getDreamsSaveButton() {
    return document.querySelector<HTMLButtonElement>('[data-testid="dreams-settings-save"]')!;
}

function getAdminConfigSavePayload() {
    const saveCall = mockFetch.mock.calls.find(([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
        String(input).includes('/api/admin/config') && init?.method === 'PUT'
    );
    expect(saveCall).toBeTruthy();
    return JSON.parse(String(saveCall![1]!.body)) as Record<string, unknown>;
}

// ── AdminPanel grouped sidebar navigation ─────────────────────

describe('AdminPanel — sidebar layout zones', () => {
    it('renders the sidebar with fixed header, scrollable nav, and fixed footer zones', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => {
            const sidebar = document.querySelector('.ar-sidebar');
            expect(sidebar).toBeTruthy();
            expect(sidebar!.querySelector('.ar-sidebar-head')).toBeTruthy();
            expect(sidebar!.querySelector('.ar-sidebar-nav')).toBeTruthy();
            expect(sidebar!.querySelector('.ar-sidebar-foot')).toBeTruthy();
        });
    });

    it('renders brand/title inside the fixed header zone', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => {
            const head = document.querySelector('.ar-sidebar-head');
            expect(head).toBeTruthy();
            expect(head!.querySelector('.ar-brand')).toBeTruthy();
            expect(head!.textContent).toContain('CoC Admin');
        });
    });

    it('renders nav groups inside the scrollable middle zone', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => {
            const nav = document.querySelector('.ar-sidebar-nav');
            expect(nav).toBeTruthy();
            const labels = Array.from(nav!.querySelectorAll('.ar-nav-group-label')).map(el => el.textContent);
            expect(labels).toEqual(['Configure', 'Knowledge', 'Connections', 'Operations', 'Developer / Internals']);
        });
    });

    it('renders restart button in the fixed footer zone', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => {
            const foot = document.querySelector('.ar-sidebar-foot');
            expect(foot).toBeTruthy();
            const restartBtn = foot!.querySelector('[data-testid="sidebar-restart-btn"]') as HTMLButtonElement;
            expect(restartBtn).toBeTruthy();
            expect(restartBtn.textContent).toContain('Restart Server');
            expect(restartBtn.disabled).toBe(false);
        });
    });

    it('sidebar restart button triggers the restart handler', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.querySelector('[data-testid="sidebar-restart-btn"]')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.querySelector('[data-testid="sidebar-restart-btn"]')!);
        });

        const restartCall = mockFetch.mock.calls.find(
            (call: any[]) => String(call[0]).endsWith('/rpc/coc.v1.ServerService/RestartServer')
        );
        expect(restartCall).toBeTruthy();
    });
});

// ── Restart controls hidden inside the Electron desktop shell ──
//
// Restart is a two-part design (server exits 75, external supervisor re-forks).
// coc-desktop has the exit half but no supervisor, so restart bricks the server
// there. The SPA hides both restart controls whenever it detects the Electron
// shell via the window.cocDesktop bridge. These tests stub that bridge; the
// afterEach above deletes window.cocDesktop so no other suite sees it.

describe('AdminPanel — restart controls hidden in the Electron desktop shell', () => {
    it('hides the sidebar restart button when window.cocDesktop.isDesktop is true', async () => {
        (window as any).cocDesktop = { isDesktop: true };
        await act(async () => { renderAdmin(); });
        // The sidebar footer zone still renders — only the restart button is gone.
        await waitFor(() => expect(document.querySelector('.ar-sidebar-foot')).toBeTruthy());
        expect(document.querySelector('[data-testid="sidebar-restart-btn"]')).toBeNull();
    });

    it('hides the Server-tab "Rebuild & Restart" row when in the desktop shell', async () => {
        mockServerTabFetch();
        (window as any).cocDesktop = { isDesktop: true };
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.querySelector('[data-testid="admin-tab-server"]')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.querySelector('[data-testid="admin-tab-server"]')!);
        });

        // The Server tab renders (Runtime card present) but the restart row does not.
        await waitFor(() => expect(document.body.textContent).toContain('Runtime'));
        expect(document.getElementById('admin-restart-btn')).toBeNull();
        expect(document.getElementById('admin-restart-status')).toBeNull();
    });

    it('renders both restart controls when not in the desktop shell (web / CLI path)', async () => {
        // No window.cocDesktop bridge → web-served SPA, where restart works.
        mockServerTabFetch();
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.querySelector('[data-testid="sidebar-restart-btn"]')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.querySelector('[data-testid="admin-tab-server"]')!);
        });

        await waitFor(() => expect(document.getElementById('admin-restart-btn')).toBeTruthy());
    });
});

describe('AdminPanel — grouped sidebar navigation', () => {
    it('renders user-intent nav groups in the sidebar', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => {
            const labels = Array.from(document.querySelectorAll('.ar-sidebar .ar-nav-group-label')).map(node => node.textContent);
            expect(labels).toEqual(['Configure', 'Knowledge', 'Connections', 'Operations', 'Developer / Internals']);
        });
    });

    it('renders embedded tool rows in their task groups by default (servers disabled)', async () => {
        delete (window as any).__DASHBOARD_CONFIG__;
        await act(async () => { renderAdmin(); });
        await waitFor(() => {
            expect(document.getElementById('skills-toggle')).toBeTruthy();
            expect(document.getElementById('logs-toggle')).toBeTruthy();
            expect(document.getElementById('stats-toggle')).toBeTruthy();
        });
        // Models and Servers are not in tool nav (models moved to Agent Provider, servers gated).
        expect(document.getElementById('servers-toggle')).toBeNull();
    });

    it('renders Servers row when serversEnabled is true', async () => {
        (window as any).__DASHBOARD_CONFIG__ = {
            apiBasePath: '/api',
            wsPath: '/ws',
            serversEnabled: true,
        };
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('servers-toggle')).toBeTruthy());
    });

    it('orders embedded tools by their user-intent groups', async () => {
        (window as any).__DASHBOARD_CONFIG__ = {
            apiBasePath: '/api',
            wsPath: '/ws',
            serversEnabled: true,
        };
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('servers-toggle')).toBeTruthy());

        const groups = Array.from(document.querySelectorAll('.ar-sidebar .ar-nav-group')).map(group => ({
            label: group.querySelector('.ar-nav-group-label')?.textContent ?? '',
            ids: Array.from(group.querySelectorAll('.ar-nav-item')).map(item => item.id).filter(Boolean),
        }));

        expect(groups).toEqual([
            { label: 'Configure', ids: ['servers-toggle'] },
            { label: 'Knowledge', ids: ['skills-toggle', 'dreams-admin-toggle'] },
            { label: 'Connections', ids: [] },
            { label: 'Operations', ids: ['stats-toggle', 'logs-toggle'] },
            { label: 'Developer / Internals', ids: [] },
        ]);
        expect(document.querySelector('[data-testid="admin-tab-messaging"]')?.closest('.ar-nav-group')
            ?.querySelector('.ar-nav-group-label')?.textContent).toBe('Connections');
    });

    it('each embedded tool row carries data-tab attribute matching its global route', async () => {
        (window as any).__DASHBOARD_CONFIG__ = {
            apiBasePath: '/api',
            wsPath: '/ws',
            serversEnabled: true,
        };
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('servers-toggle')).toBeTruthy());
        expect(document.getElementById('skills-toggle')!.getAttribute('data-tab')).toBe('skills');
        expect(document.getElementById('dreams-admin-toggle')!.getAttribute('data-tab')).toBe('dreams-admin');
        expect(document.getElementById('logs-toggle')!.getAttribute('data-tab')).toBe('logs');
        expect(document.getElementById('stats-toggle')!.getAttribute('data-tab')).toBe('stats');
        expect(document.getElementById('servers-toggle')!.getAttribute('data-tab')).toBe('servers');
    });

    it('clicking an embedded tool row updates location.hash to the corresponding global route', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('logs-toggle')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.getElementById('logs-toggle')!);
        });
        expect(window.location.hash).toBe('#logs');

        await act(async () => {
            fireEvent.click(document.getElementById('stats-toggle')!);
        });
        expect(window.location.hash).toBe('#stats');

        await act(async () => {
            fireEvent.click(document.getElementById('skills-toggle')!);
        });
        expect(window.location.hash).toBe('#skills');
    });

    it('embedded tool rows are accessible (aria-label + title)', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('logs-toggle')).toBeTruthy());
        const logs = document.getElementById('logs-toggle')!;
        expect(logs.getAttribute('aria-label')).toBe('Logs');
        expect(logs.getAttribute('title')).toBe('Logs');
    });
});

// ── Tool views render embedded in the admin right panel ──────

describe('AdminPanel — embedded tools render in the right panel', () => {
    it('starts with no embed shown (default activeTab is "repos")', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('skills-toggle')).toBeTruthy());
        // None of the tool embed wrappers should be mounted while the
        // dashboard tab is still 'repos'.
        expect(document.querySelector('[data-testid^="admin-tool-embed-"]')).toBeNull();
    });

    it('clicking the Skills row mounts the embedded SkillsView in the right panel', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('skills-toggle')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.getElementById('skills-toggle')!);
        });

        // Embed wrapper is mounted with the matching testid…
        await waitFor(() => expect(document.querySelector('[data-testid="admin-tool-embed-skills"]')).toBeTruthy());
        // …and the SkillsView itself renders inside it (carries `id="view-skills"`).
        await waitFor(() => expect(document.getElementById('view-skills')).toBeTruthy(), { timeout: 10_000 });
        // No standalone admin Configure card should be present in embed mode.
        expect(document.querySelector('[data-testid="settings-cards"]')).toBeNull();
    });

    it('clicking the Logs row mounts the embedded LogsView in the right panel', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('logs-toggle')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.getElementById('logs-toggle')!);
        });

        await waitFor(() => expect(document.querySelector('[data-testid="admin-tool-embed-logs"]')).toBeTruthy());
        await waitFor(() => expect(document.querySelector('[data-testid="logs-view"]')).toBeTruthy());
    });

    it('marks the active embedded tool row with is-active + aria-current="page"', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('skills-toggle')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.getElementById('skills-toggle')!);
        });

        await waitFor(() => {
            const skills = document.getElementById('skills-toggle')!;
            expect(skills.className).toContain('is-active');
            expect(skills.getAttribute('aria-current')).toBe('page');
        });
        // Other embedded tool rows are not marked active.
        expect(document.getElementById('logs-toggle')!.className).not.toContain('is-active');
        expect(document.getElementById('logs-toggle')!.getAttribute('aria-current')).toBeNull();
    });

    // AC-03 — every tool route that used to be its own full page now renders
    // inside the admin dialog. Sweep all of them in one pass so a tab that
    // loses its embed wrapper or its sidebar highlight can't slip through.
    it('every embedded tool route mounts its view with the sidebar row highlighted', async () => {
        (window as any).__DASHBOARD_CONFIG__ = {
            apiBasePath: '/api',
            wsPath: '/ws',
            serversEnabled: true,
        };
        mockDreamsAdminConfig();
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('servers-toggle')).toBeTruthy());

        const toolTabs = ['skills', 'dreams-admin', 'stats', 'logs', 'servers'];
        for (const tab of toolTabs) {
            await act(async () => {
                fireEvent.click(document.getElementById(`${tab}-toggle`)!);
            });

            await waitFor(() => {
                expect(document.querySelector(`[data-testid="admin-tool-embed-${tab}"]`)).toBeTruthy();
            });

            const row = document.getElementById(`${tab}-toggle`)!;
            expect(row.className, `${tab} row should be active`).toContain('is-active');
            expect(row.getAttribute('aria-current')).toBe('page');

            // Exactly one nav row is highlighted at a time.
            const active = document.querySelectorAll('.ar-nav-item.is-active');
            expect(active.length, `${tab} should be the only active row`).toBe(1);
        }

        // …and Configure — the seventh admin-shell route — takes the highlight
        // back when the user returns to it.
        await act(async () => {
            fireEvent.click(document.querySelector<HTMLButtonElement>('[data-testid="settings-nav-configure"]')!);
        });
        await waitFor(() => {
            expect(document.querySelector('[data-testid^="admin-tool-embed-"]')).toBeNull();
        });
        expect(document.querySelectorAll('.ar-nav-item.is-active').length).toBe(1);
    });

    it('clears admin/settings row is-active styling when an embedded tool view is active', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('skills-toggle')).toBeTruthy());

        // Default admin sub-section is settings; before clicking a tool,
        // the single "Configure" sidebar item is active.
        const configureRow = document.querySelector<HTMLButtonElement>('[data-testid="settings-nav-configure"]')!;
        expect(configureRow.className).toContain('is-active');

        await act(async () => {
            fireEvent.click(document.getElementById('skills-toggle')!);
        });

        await waitFor(() => {
            // Once a tool is embedded, the Configure sidebar item should no longer be active.
            expect(document.querySelector<HTMLButtonElement>('[data-testid="settings-nav-configure"]')!.className).not.toContain('is-active');
        });
    });

    it('breadcrumb reads "<Group> / <Label>" while a tool is embedded', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('skills-toggle')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.getElementById('skills-toggle')!);
        });

        await waitFor(() => expect(document.querySelector('[data-testid="admin-tool-embed-skills"]')).toBeTruthy());
        const crumb = document.querySelector('.ar-breadcrumb');
        expect(crumb).toBeTruthy();
        expect(crumb!.textContent).toContain('Knowledge');
        expect(crumb!.textContent).toContain('Skills');
    });

    it('clicking the Configure sidebar item after an embedded tool view restores the admin page', async () => {
        await act(async () => { renderAdmin(); });
        await waitFor(() => expect(document.getElementById('skills-toggle')).toBeTruthy());

        await act(async () => {
            fireEvent.click(document.getElementById('skills-toggle')!);
        });
        await waitFor(() => expect(document.querySelector('[data-testid="admin-tool-embed-skills"]')).toBeTruthy());

        // Click the "Configure" sidebar item — embed should unmount and the settings
        // page should render with the sub-tab bar and default (ai) card.
        await act(async () => {
            fireEvent.click(document.querySelector<HTMLButtonElement>('[data-testid="settings-nav-configure"]')!);
        });

        await waitFor(() => expect(document.querySelector('[data-testid="admin-tool-embed-skills"]')).toBeNull());
        // Settings cards container is back.
        expect(document.querySelector('[data-testid="settings-cards"]')).toBeTruthy();
        // Default (AI & Execution) card is visible.
        expect(document.querySelector('[data-testid="settings-ai-execution"]')).toBeTruthy();
        // The in-page sub-tab bar is rendered; clicking Chat switches to that section.
        await act(async () => {
            fireEvent.click(document.querySelector<HTMLButtonElement>('[data-testid="settings-subtab-chat"]')!);
        });
        await waitFor(() => expect(document.querySelector('[data-testid="settings-chat"]')).toBeTruthy());
        // Chat tab is now marked active.
        expect(document.querySelector<HTMLButtonElement>('[data-testid="settings-subtab-chat"]')!.className).toContain('is-active');
    });

    // Regression: the embedded Dreams config is a draft Save/Cancel card.
    it.each([
        ['Ctrl+S', { ctrlKey: true }],
        ['Command+S', { metaKey: true }],
    ])('%s saves dirty Dreams settings', async (_label, modifier) => {
        mockDreamsAdminConfig();
        await openDreamsAdminSettings();
        await act(async () => {
            fireEvent.change(document.querySelector<HTMLInputElement>('[data-testid="dreams-timeout-minutes"]')!, { target: { value: '30' } });
        });

        const event = new KeyboardEvent('keydown', { key: 's', ...modifier, bubbles: true, cancelable: true });
        await act(async () => { window.dispatchEvent(event); });

        expect(event.defaultPrevented).toBe(true);
        await waitFor(() => expect(getAdminConfigSavePayload()).toMatchObject({ 'dreams.timeoutMs': 1_800_000 }));
        await waitFor(() => expect(getDreamsSaveButton().disabled).toBe(true));
    });

    it('Ctrl+S on invalid Dreams settings keeps the draft without writing', async () => {
        mockDreamsAdminConfig();
        await openDreamsAdminSettings();
        await act(async () => {
            fireEvent.change(document.querySelector<HTMLInputElement>('[data-testid="dreams-timeout-minutes"]')!, { target: { value: '0' } });
        });

        const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
        await act(async () => { window.dispatchEvent(event); });

        expect(event.defaultPrevented).toBe(true);
        expect(mockFetch.mock.calls.some(([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
            String(input).includes('/api/admin/config') && init?.method === 'PUT')).toBe(false);
        expect(document.querySelector<HTMLInputElement>('[data-testid="dreams-timeout-minutes"]')!.value).toBe('0');
        expect(document.body.textContent).toContain('Dreams run timeout must be a positive whole number of minutes');
    });

    it('saves the Dreams idle check interval in milliseconds after editing minutes', async () => {
        mockDreamsAdminConfig();
        await openDreamsAdminSettings();

        const intervalInput = document.querySelector<HTMLInputElement>('[data-testid="dreams-idle-check-interval-minutes"]')!;
        expect(intervalInput.value).toBe('5');
        expect(document.querySelector<HTMLButtonElement>('[data-testid="dreams-provider-claude"]')?.getAttribute('aria-pressed')).toBe('true');
        expect(document.querySelector<HTMLInputElement>('[data-testid="dreams-default-model"]')!.value).toBe('claude-sonnet-4.6');
        expect(document.querySelector<HTMLInputElement>('[data-testid="dreams-timeout-minutes"]')!.value).toBe('60');

        await act(async () => {
            fireEvent.change(intervalInput, { target: { value: '12' } });
            fireEvent.click(document.querySelector<HTMLButtonElement>('[data-testid="dreams-provider-codex"]')!);
            fireEvent.change(document.querySelector<HTMLInputElement>('[data-testid="dreams-default-model"]')!, { target: { value: 'gpt-5-codex' } });
            fireEvent.change(document.querySelector<HTMLInputElement>('[data-testid="dreams-timeout-minutes"]')!, { target: { value: '30' } });
        });
        await act(async () => {
            fireEvent.click(document.querySelector<HTMLButtonElement>('[data-testid="dreams-settings-save"]')!);
        });

        expect(getAdminConfigSavePayload()).toEqual({
            'dreams.provider': 'codex',
            'dreams.model': 'gpt-5-codex',
            'dreams.idleCheckIntervalMs': 720_000,
            'dreams.timeoutMs': 1_800_000,
        });
    });

    it.each([
        {
            field: 'provider',
            edit: () => fireEvent.click(document.querySelector<HTMLButtonElement>('[data-testid="dreams-provider-codex"]')!),
            expected: { 'dreams.provider': 'codex' },
        },
        {
            field: 'model',
            edit: () => fireEvent.change(document.querySelector<HTMLInputElement>('[data-testid="dreams-default-model"]')!, { target: { value: 'claude-opus-4.1' } }),
            expected: { 'dreams.model': 'claude-opus-4.1' },
        },
        {
            field: 'timeout',
            edit: () => fireEvent.change(document.querySelector<HTMLInputElement>('[data-testid="dreams-timeout-minutes"]')!, { target: { value: '45' } }),
            expected: { 'dreams.timeoutMs': 2_700_000 },
        },
    ])('enables Save and writes only the edited Dreams $field', async ({ edit, expected }) => {
        mockDreamsAdminConfig();
        await openDreamsAdminSettings();

        expect(getDreamsSaveButton().disabled).toBe(true);

        await act(async () => {
            edit();
        });

        await waitFor(() => expect(getDreamsSaveButton().disabled).toBe(false));

        await act(async () => {
            fireEvent.click(getDreamsSaveButton());
        });

        expect(getAdminConfigSavePayload()).toEqual(expected);
    });

    it('keeps Save disabled with an inline error while a minutes field is invalid', async () => {
        mockDreamsAdminConfig();
        await openDreamsAdminSettings();
        await act(async () => {
            fireEvent.change(document.querySelector<HTMLInputElement>('[data-testid="dreams-idle-check-interval-minutes"]')!, { target: { value: '-3' } });
        });

        expect(getDreamsSaveButton().disabled).toBe(true);
        expect(document.querySelector('[data-testid="dreams-idle-check-interval-minutes-error"]')?.textContent).toBe('Must be at least 1 minute');

        await act(async () => {
            fireEvent.change(document.querySelector<HTMLInputElement>('[data-testid="dreams-idle-check-interval-minutes"]')!, { target: { value: '3' } });
        });
        expect(getDreamsSaveButton().disabled).toBe(false);
        expect(document.querySelector('[data-testid="dreams-idle-check-interval-minutes-error"]')).toBeNull();
    });
});
