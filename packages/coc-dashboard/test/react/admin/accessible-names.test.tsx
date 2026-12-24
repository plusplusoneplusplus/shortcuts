// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { computeAccessibleName } from 'dom-accessibility-api';
import { AppProvider } from '../../../src/react/contexts/AppContext';
import { AdminPanel } from '../../../src/react/admin/AdminPanel';
import { AdminRow } from '../../../src/react/admin/adminControls';
import { SkillsInstalledPanel } from '../../../src/react/features/skills/SkillsInstalledPanel';

const mockFetch = vi.fn();
const mockFetchApi = vi.hoisted(() => vi.fn());

vi.mock('../../../src/react/features/skills/skillExtensions', () => ({
    listGlobalSkills: async () => (await mockFetchApi('/skills'))?.skills ?? [],
    getGlobalSkillSettings: () => mockFetchApi('/skills/config'),
    setGlobalSkillEnabled: vi.fn(),
    getSkill: vi.fn(),
    deleteSkill: vi.fn(),
}));

const CONTROLS = 'button, input, select, textarea, [role="switch"], [role="checkbox"]';

function unnamedControls(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll<HTMLElement>(CONTROLS))
        .filter(el => !(el instanceof HTMLInputElement && el.type === 'hidden'))
        .filter(el => computeAccessibleName(el).trim() === '')
        .map(el => el.getAttribute('data-testid') ?? el.outerHTML.slice(0, 120));
}

function jsonResponse(body: unknown) {
    return { ok: true, json: () => Promise.resolve(body) } as Response;
}

beforeEach(() => {
    mockFetch.mockReset();
    global.fetch = mockFetch;
    window.location.hash = '';
    mockFetch.mockImplementation((url: string) => {
        if (url.includes('/admin/config')) {
            return Promise.resolve(jsonResponse({
                resolved: {
                    model: 'gpt-4', parallel: 2, timeout: 60, output: 'json',
                    showReportIntent: false, toolCompactness: 1, taskCardDensity: 'compact',
                    terminal: { enabled: false }, notes: { enabled: false }, myWork: { enabled: false },
                    chat: { followUpSuggestions: { enabled: true, count: 3 }, askUser: { enabled: true } },
                },
                sources: {},
            }));
        }
        if (url.includes('/messaging/teams/status')) {
            return Promise.resolve(jsonResponse({
                enabled: false, status: 'disconnected', error: null, authStatus: 'authenticated',
                oauthAvailable: true, teamsOAuthAvailable: true, tenantId: '', teamName: 'Eng', channelName: 'General', botName: 'CoC',
            }));
        }
        if (url.includes('/preferences')) {
            return Promise.resolve(jsonResponse({ theme: 'auto', reposSidebarCollapsed: false }));
        }
        return Promise.resolve(jsonResponse({}));
    });
});

describe('accessible names', () => {
    it.each(['ai', 'chat', 'appearance', 'features', 'integrations'])(
        'every control on the Admin %s page has a name',
        async (sub) => {
            let container!: HTMLElement;
            await act(async () => { container = render(<AppProvider><AdminPanel /></AppProvider>).container; });
            await waitFor(() => expect(screen.getByTestId(`settings-subtab-${sub}`)).toBeDefined());
            await act(async () => { fireEvent.click(screen.getByTestId(`settings-subtab-${sub}`)); });
            await waitFor(() => expect(container.querySelector('.ar-row')).not.toBeNull(), { timeout: 10000 });
            expect(unnamedControls(container)).toEqual([]);
        },
    );

    it.each(['data', 'server', 'phones', 'prompts', 'agents', 'models', 'messaging', 'slack', 'telegram', 'whatsapp', 'browser', 'sandboxes', 'voice', 'plugins'])(
        'every control on the Admin %s tab has a name',
        async (tab) => {
            let container!: HTMLElement;
            await act(async () => { container = render(<AppProvider><AdminPanel /></AppProvider>).container; });
            const btn = await screen.findByTestId(`admin-tab-${tab}`, undefined, { timeout: 10000 });
            await act(async () => { fireEvent.click(btn); });
            await act(async () => { await new Promise(r => setTimeout(r, 300)); });
            expect(container.querySelectorAll(CONTROLS).length).toBeGreaterThan(0);
            expect(unnamedControls(container)).toEqual([]);
        },
    );

    it('every control on the Admin providers page has a name', async () => {
        let container!: HTMLElement;
        await act(async () => { container = render(<AppProvider><AdminPanel /></AppProvider>).container; });
        const btn = await screen.findByTestId('settings-subtab-providers', undefined, { timeout: 10000 });
        await act(async () => { fireEvent.click(btn); });
        await act(async () => { await new Promise(r => setTimeout(r, 300)); });
        expect(unnamedControls(container)).toEqual([]);
    });

    it('names a control that appears later inside a row', async () => {
        // Only Late's own state changes, so the row does not render again.
        function Late() {
            const [shown, setShown] = React.useState(false);
            return (
                <>
                    <button type="button" onClick={() => setShown(true)}>show</button>
                    {shown && <input data-testid="late-input" />}
                </>
            );
        }
        render(<AppProvider><AdminRow name="Late row"><Late /></AdminRow></AppProvider>);
        fireEvent.click(screen.getByText('show'));
        const input = await screen.findByTestId('late-input');
        await waitFor(() => expect(computeAccessibleName(input)).toBe('Late row'));
    });

    it('names each Admin toggle after its row', async () => {
        await act(async () => { render(<AppProvider><AdminPanel /></AppProvider>); });
        await waitFor(() => expect(screen.getByTestId('settings-subtab-appearance')).toBeDefined());
        await act(async () => { fireEvent.click(screen.getByTestId('settings-subtab-appearance')); });
        const toggle = await screen.findByTestId('pref-html-embed-enabled', undefined, { timeout: 10000 });
        expect(computeAccessibleName(toggle)).toBe('Inline HTML previews');
    });

    it('every installed skill switch has a name', async () => {
        const skills = Array.from({ length: 5 }, (_, i) => ({ name: `skill-${i}`, description: 'd', version: '1.0.0' }));
        mockFetchApi
            .mockResolvedValueOnce({ skills })
            .mockResolvedValue({ skills: [], disabledSkills: [] });
        const { container } = render(<SkillsInstalledPanel />);
        const toggle = await screen.findByTestId('skills-installed-toggle-skill-0');
        expect(computeAccessibleName(toggle)).toBe('skill-0');
        expect(unnamedControls(container)).toEqual([]);
    });
});
