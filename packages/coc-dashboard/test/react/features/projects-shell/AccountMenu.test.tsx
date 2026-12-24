/**
 * Tests for the Projects shell footer account menu: the machine row, the
 * quota ring, per-provider usage rows and the menu actions.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { quotaList, snapshot } from '../../../helpers/provider-quota';
import { AccountMenuView, buildUsageRows, usageErrorDetail, usageErrorReason } from '../../../../src/react/features/projects-shell/AccountMenu';

const NOW = Date.parse('2026-12-12T12:00:00Z');

function window_(type: string, remaining: number, resetDate?: string) {
    return snapshot({ type, usedRequests: Math.round((1 - remaining) * 100), remainingPercentage: remaining, resetDate });
}

const quota = quotaList([
    { id: 'claude', snapshots: [window_('five_hour', 0.38, '2026-12-12T14:10:00Z'), window_('seven_day', 0.9)] },
    { id: 'copilot', snapshots: [window_('premium_interactions', 0.81)] },
    { id: 'codex', snapshots: [{ ...window_('chat', 1), unlimited: true }] },
], '2026-12-12T11:59:00Z');

function renderMenu(overrides: Partial<Parameters<typeof AccountMenuView>[0]> = {}) {
    const props = {
        machineName: 'devbox',
        version: '3.5.66',
        commit: 'a1b2c3d4e5',
        wsStatus: 'open' as const,
        quota,
        theme: 'dark' as const,
        onSelectTheme: vi.fn(),
        onOpenSettings: vi.fn(),
        onNavigate: vi.fn(),
        ...overrides,
    };
    render(<AccountMenuView {...props} />);
    return props;
}

describe('buildUsageRows', () => {
    it('summarises each provider by its tightest window, unlimited pools and errors', () => {
        const rows = buildUsageRows(quota, NOW);
        expect(rows.map(r => [r.id, r.label, r.remainingPercent])).toEqual([
            ['claude', 'Claude', 38],
            ['copilot', 'Copilot', 81],
            ['codex', 'Codex', null],
        ]);
        expect(rows[0].detail).toBe('5h · Reset Dec 12, 2026, 2:10 PM · 2h 10m left');
        expect(rows[2].detail).toBe('Unlimited');
        expect(rows).toHaveLength(3);
    });

    it('leaves out a provider that reports no usage', () => {
        const rows = buildUsageRows({ ...quota, extensions: [...quota.extensions, ...quotaList([{ id: 'gemini' }]).extensions] }, NOW);
        expect(rows.map(r => r.id)).not.toContain('gemini');
    });

    it('turns a lookup failure into a short reason, keeping the message as the detail', () => {
        const rows = buildUsageRows(quotaList([{ id: 'copilot', error: 'Copilot SDK service not available' }]), NOW);
        expect(rows[0]).toMatchObject({ detail: 'Copilot SDK service not available', error: 'Unavailable' });
    });

    it('returns no rows before quota loads', () => {
        expect(buildUsageRows(null)).toEqual([]);
    });
});

describe('usageErrorReason', () => {
    it('reads sign-in and auth failures as Not signed in, anything else as Unavailable', () => {
        expect(usageErrorReason('Not signed in')).toBe('Not signed in');
        expect(usageErrorReason('Request failed with status 401')).toBe('Not signed in');
        expect(usageErrorReason('No credentials found for codex')).toBe('Not signed in');
        expect(usageErrorReason('Please log in first')).toBe('Not signed in');
        expect(usageErrorReason('Copilot SDK service not available')).toBe('Unavailable');
        expect(usageErrorReason('ETIMEDOUT')).toBe('Unavailable');
    });
});

describe('usageErrorDetail', () => {
    it('keeps the first sentence and drops bracketed diagnostics', () => {
        expect(usageErrorDetail('Copilot CLI is not signed in. Run copilot login. [copilot CLI spawn: mode=native-binary, node=/opt/node]'))
            .toBe('Copilot CLI is not signed in.');
        expect(usageErrorDetail('Not signed in [mode=native-binary]\nstack line')).toBe('Not signed in');
        expect(usageErrorDetail('Version 1.2.3 failed')).toBe('Version 1.2.3 failed');
        expect(usageErrorDetail('Copilot SDK service not available')).toBe('Copilot SDK service not available');
    });
});

describe('AccountMenuView', () => {
    it('labels a different desktop app separately from the running server', () => {
        renderMenu({ desktopVersion: '9.0.0' });
        fireEvent.click(screen.getByTestId('projects-account-toggle'));
        expect(screen.getByTestId('projects-account-version').textContent).toBe('Server v3.5.66');
        expect(screen.getByTestId('projects-account-desktop-version').textContent).toBe('Desktop app v9.0.0');
        expect(screen.getByTestId('projects-account-toggle').title).toContain('CoC server v3.5.66');
        expect(screen.getByTestId('projects-account-toggle').title).toContain('Desktop app v9.0.0');
    });
    it('shows the machine row closed, with version, connection and quota ring', () => {
        renderMenu();
        const toggle = screen.getByTestId('projects-account-toggle');
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(screen.getByTestId('projects-account-name').textContent).toBe('devbox');
        expect(toggle.getAttribute('title')).toBe('devbox · CoC server v3.5.66 (a1b2c3d) · Connected');
        expect(screen.getByTestId('projects-account-ring').getAttribute('title')).toBe('Claude 5h: 38% left');
        expect(screen.getByTestId('projects-account-gauge').getAttribute('data-used-percent')).toBe('62');
        expect(screen.queryByTestId('projects-account-menu')).toBeNull();
    });

    it('opens the AI providers settings from a failed usage row', () => {
        const props = renderMenu({ quota: quotaList([{ id: 'freehand', error: 'Not signed in' }]) });
        fireEvent.click(screen.getByTestId('projects-account-toggle'));
        const failed = screen.getAllByTestId('projects-account-usage-row').find(r => r.getAttribute('data-provider') === 'freehand')!;
        fireEvent.click(failed);
        expect(props.onNavigate).toHaveBeenLastCalledWith('#admin/agents');
        expect(screen.queryByTestId('projects-account-menu')).toBeNull();
    });

    it('opens the menu with header, usage rows and actions', () => {
        const props = renderMenu();
        fireEvent.click(screen.getByTestId('projects-account-toggle'));
        const menu = screen.getByTestId('projects-account-menu');
        const versionEl = screen.getByTestId('projects-account-version');
        expect(versionEl.textContent).toBe('Server v3.5.66');
        expect(versionEl.getAttribute('title')).toBe('CoC server v3.5.66 (a1b2c3d)');
        // Connected shows only the dot; the label is its tooltip.
        const ws = screen.getByTestId('projects-account-ws');
        expect(ws.textContent).toBe('');
        expect(ws.getAttribute('title')).toBe('Connected');
        const rows = within(menu).getAllByTestId('projects-account-usage-row');
        expect(rows.map(r => r.getAttribute('data-provider'))).toEqual(['claude', 'copilot', 'codex']);
        // One tight row per provider: name, bar of what's left, percent; reset info in the tooltip.
        // "left", so a full bar never reads as used up.
        expect(rows[0].textContent).toBe('Claude38% left');
        expect(rows[0].getAttribute('title')).toMatch(/^38% left · 5h · Reset /);
        expect((within(rows[0]).getByTestId('projects-account-usage-bar') as HTMLElement).style.width).toBe('38%');
        expect(rows[2].textContent).toBe('CodexUnlimited');
        expect(within(rows[2]).queryByTestId('projects-account-usage-bar')).toBeNull();
        expect(rows[0].tagName).toBe('DIV');

        fireEvent.click(screen.getByTestId('projects-account-usage-details'));
        expect(props.onNavigate).toHaveBeenLastCalledWith('#admin/agents');
        expect(screen.queryByTestId('projects-account-menu')).toBeNull();
    });

    it('wires settings and theme, with no Tools section or classic look row', () => {
        const props = renderMenu();
        const open = () => fireEvent.click(screen.getByTestId('projects-account-toggle'));

        open();
        fireEvent.click(screen.getByTestId('projects-settings'));
        expect(props.onOpenSettings).toHaveBeenCalledOnce();

        open();
        expect(screen.queryByTestId('projects-account-providers')).toBeNull();
        expect(screen.getByTestId('projects-account-theme-dark').getAttribute('aria-pressed')).toBe('true');
        for (const [id, label] of [['light', 'Light'], ['dark', 'Dark'], ['auto', 'System']]) {
            const btn = screen.getByTestId(`projects-account-theme-${id}`);
            expect(btn.getAttribute('aria-label')).toBe(label);
            expect(btn.getAttribute('title')).toBe(label);
            expect(btn.textContent).toBe('');
            expect(btn.querySelector('svg')).toBeTruthy();
        }
        fireEvent.click(screen.getByTestId('projects-account-theme-light'));
        expect(props.onSelectTheme).toHaveBeenCalledWith('light');
        expect(screen.getByTestId('projects-account-menu')).toBeTruthy();

        // Admin tools live in Settings' sidebar, not in this menu.
        expect(screen.queryByTestId('projects-account-tools')).toBeNull();
        expect(screen.queryByTestId('projects-account-dev-tools')).toBeNull();
        expect(screen.getByTestId('projects-account-menu').textContent).not.toMatch(/Tools/);

        // Switching back to the classic look is the "New look: Projects" Admin setting.
        expect(screen.queryByTestId('projects-classic-look')).toBeNull();
        expect(screen.getByTestId('projects-account-menu').textContent).not.toMatch(/classic look/i);
    });

    it('closes on Escape and on a click outside', () => {
        renderMenu();
        fireEvent.click(screen.getByTestId('projects-account-toggle'));
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('projects-account-menu')).toBeNull();
        fireEvent.click(screen.getByTestId('projects-account-toggle'));
        fireEvent.mouseDown(document.body);
        expect(screen.queryByTestId('projects-account-menu')).toBeNull();
    });

    it('handles no version, a dropped connection and no quota yet', () => {
        renderMenu({ version: null, commit: null, wsStatus: 'closed', quota: null, quotaLoading: true });
        expect(screen.getByTestId('projects-account-toggle').getAttribute('title')).toBe('devbox · CoC server · Disconnected');
        expect(screen.getByTestId('projects-account-ring').getAttribute('title')).toBe('Provider quota');
        fireEvent.click(screen.getByTestId('projects-account-toggle'));
        expect(screen.getByTestId('projects-account-usage').textContent).toBe('Loading quota…');
        expect(screen.getByTestId('projects-account-ws').textContent).toBe('Disconnected');
        expect(screen.getByTestId('projects-account-version').textContent).toBe('CoC');
    });

    it('moves focus into the menu, steps through it with the arrow keys and returns focus on Escape', () => {
        renderMenu();
        const toggle = screen.getByTestId('projects-account-toggle');
        toggle.focus();
        fireEvent.click(toggle);
        const items = Array.from(screen.getByTestId('projects-account-menu').querySelectorAll('button'));
        expect(document.activeElement).toBe(items[0]);
        fireEvent.keyDown(document, { key: 'ArrowDown' });
        expect(document.activeElement).toBe(items[1]);
        fireEvent.keyDown(document, { key: 'ArrowUp' });
        fireEvent.keyDown(document, { key: 'ArrowUp' });
        expect(document.activeElement).toBe(items[items.length - 1]);
        expect(items.some(el => el.getAttribute('data-testid') === 'projects-settings')).toBe(true);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('projects-account-menu')).toBeNull();
        expect(document.activeElement).toBe(toggle);
    });
});
