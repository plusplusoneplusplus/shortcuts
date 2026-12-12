/**
 * Tests for GitPanelHeader — split action dropdown button.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { GitPanelHeader } from '../../../src/react/features/git/GitPanelHeader';

const defaultProps = {
    branch: 'main',
    ahead: 0,
    behind: 0,
    refreshing: false,
    onRefresh: vi.fn(),
};

function renderHeader(overrides: Partial<Parameters<typeof GitPanelHeader>[0]> = {}) {
    return render(<GitPanelHeader {...defaultProps} {...overrides} />);
}

// ── Basic rendering ────────────────────────────────────────────────────────────

describe('basic rendering', () => {
    it('renders branch pill with branch name', () => {
        renderHeader();
        expect(screen.getByTestId('git-branch-pill').textContent).toContain('main');
    });

    it('places the optional repository selector in the same toolbar as the branch', () => {
        renderHeader({ repositorySelector: <select aria-label="Member repository"><option>repo-a</option></select> });
        const header = screen.getByTestId('git-panel-header');
        const picker = screen.getByRole('combobox', { name: 'Member repository' });
        expect(header.contains(picker)).toBe(true);
        // `repo / branch`: a slash separator sits between the picker and the branch.
        const separator = picker.nextElementSibling!;
        expect(separator.textContent).toBe('/');
        expect(separator.nextElementSibling).toBe(screen.getByTestId('git-branch-pill'));
    });

    it('lets the branch breadcrumb shrink first and drop out in a narrow column instead of overlapping the repo', () => {
        renderHeader({ repositorySelector: <select aria-label="Member repository"><option>repo-a</option></select> });
        const pill = screen.getByTestId('git-branch-pill');
        const separator = pill.previousElementSibling!;
        expect(pill.className).toContain('shrink-[3]');
        expect(pill.className).toContain('min-w-[3.5rem]');
        expect(pill.className).toContain('[@container_(max-width:279px)]:hidden');
        expect(separator.className).toContain('[@container_(max-width:279px)]:hidden');
    });

    it('omits the breadcrumb separator and keeps the branch icon without a repository selector', () => {
        renderHeader();
        const pill = screen.getByTestId('git-branch-pill');
        expect(pill.previousElementSibling).toBeNull();
        expect(pill.querySelector('svg')).toBeTruthy();
    });

    it('renders refresh button', () => {
        renderHeader();
        expect(screen.getByTestId('git-refresh-btn')).toBeTruthy();
    });

    it('does NOT render split button when no action handlers provided', () => {
        renderHeader();
        expect(screen.queryByTestId('git-sync-split-btn')).toBeNull();
    });

    it('renders split button when onPull is provided', () => {
        renderHeader({ onPull: vi.fn() });
        expect(screen.getByTestId('git-sync-split-btn')).toBeTruthy();
    });

    it('renders split button when only onFetch is provided', () => {
        renderHeader({ onFetch: vi.fn() });
        expect(screen.getByTestId('git-sync-split-btn')).toBeTruthy();
    });
});

// ── Compact layout (breadcrumb branch + one bordered sync group) ─────────────

describe('redesigned layout', () => {
    it('branch is a borderless breadcrumb segment with a dropdown chevron', () => {
        renderHeader({ onBranchClick: vi.fn() });
        const pill = screen.getByTestId('git-branch-pill');
        const cls = pill.className;
        expect(cls).not.toContain('rounded-full');
        expect(cls).not.toMatch(/(^|\s)border(\s|$)/);
        expect(cls).toContain('font-mono');
        expect(pill.getAttribute('aria-haspopup')).toBe('dialog');
        // branch icon + chevron
        expect(pill.querySelectorAll('svg').length).toBe(2);
    });

    it('passes the branch button rect to onBranchClick so the picker can anchor under it', () => {
        const onBranchClick = vi.fn();
        renderHeader({ onBranchClick });
        fireEvent.click(screen.getByTestId('git-branch-pill'));
        expect(onBranchClick).toHaveBeenCalledTimes(1);
        const rect = onBranchClick.mock.calls[0][0];
        expect(typeof rect.left).toBe('number');
        expect(typeof rect.bottom).toBe('number');
    });

    it('sync group is one bordered container around primary + chevron + auto-pull', () => {
        renderHeader({ onPull: vi.fn(), onFetch: vi.fn(), onPush: vi.fn(), onAutoPullChange: vi.fn(), autoPull: { enabled: true, intervalMinutes: 1440 } });
        const group = screen.getByTestId('git-sync-group');
        expect(group.className).toContain('border');
        expect(group.className).toContain('rounded-md');
        expect(group.querySelector('[data-testid="git-sync-primary-btn"]')).toBeTruthy();
        expect(group.querySelector('[data-testid="git-sync-dropdown-toggle"]')).toBeTruthy();
        const autoPull = group.querySelector('[data-testid="git-autopull-toggle"]') as HTMLElement;
        expect(autoPull).toBeTruthy();
        // Embedded segment: divider instead of its own border, no chevron.
        expect(autoPull.className).toContain('border-l');
        expect(autoPull.className).not.toContain('rounded-md border ');
        expect(autoPull.textContent).not.toContain('▾');
        // The Pull shell itself no longer draws a border.
        const shell = screen.getByTestId('git-sync-split-btn').querySelector('.overflow-hidden')!;
        expect(shell.className).not.toMatch(/(^|\s)border(\s|$)/);
    });

    it('renders the sync group for auto-pull alone', () => {
        renderHeader({ onAutoPullChange: vi.fn() });
        expect(screen.getByTestId('git-sync-group')).toBeTruthy();
        expect(screen.queryByTestId('git-sync-split-btn')).toBeNull();
    });

    it('omits the sync group when there are no actions and no auto-pull', () => {
        renderHeader();
        expect(screen.queryByTestId('git-sync-group')).toBeNull();
    });

    it('shows the last-refreshed time inside the refresh button', () => {
        renderHeader({ lastRefreshedAt: Date.now() - 5 * 60_000 });
        const btn = screen.getByTestId('git-refresh-btn');
        expect(btn.contains(screen.getByTestId('git-last-refreshed'))).toBe(true);
    });

    it('chevron toggle has an internal vertical separator (border-l)', () => {
        renderHeader({ onPull: vi.fn() });
        const chevron = screen.getByTestId('git-sync-dropdown-toggle');
        expect(chevron.className).toContain('border-l');
    });

    it('dropdown menu renders outside the overflow-hidden shell so it is not clipped', () => {
        renderHeader({ onPull: vi.fn(), onFetch: vi.fn(), onPush: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        const dropdown = screen.getByTestId('git-sync-dropdown');
        const split = screen.getByTestId('git-sync-split-btn');
        // The dropdown is a child of the positioning wrapper, NOT of the overflow-hidden shell.
        const shell = split.querySelector('.overflow-hidden');
        expect(shell).toBeTruthy();
        expect(shell!.contains(dropdown)).toBe(false);
        expect(split.contains(dropdown)).toBe(true);
    });

    it('refresh button keeps its 24x24 icon-button styling', () => {
        renderHeader();
        const btn = screen.getByTestId('git-refresh-btn');
        const cls = btn.className;
        expect(cls).toContain('min-w-6');
        expect(cls).toContain('h-6');
        expect(cls).toContain('rounded-md');
    });
});

// ── Ahead/behind badge ─────────────────────────────────────────────────────────

describe('ahead/behind badge', () => {
    it('hides badge when both are 0', () => {
        renderHeader();
        expect(screen.queryByTestId('git-ahead-behind-badge')).toBeNull();
    });

    it('shows ahead count when ahead > 0', () => {
        renderHeader({ ahead: 3 });
        expect(screen.getByTestId('git-ahead-count').textContent).toBe('↑3');
    });

    it('shows behind count when behind > 0', () => {
        renderHeader({ behind: 2 });
        expect(screen.getByTestId('git-behind-count').textContent).toBe('↓2');
    });
});

// ── Dropdown toggle ────────────────────────────────────────────────────────────

describe('dropdown toggle', () => {
    it('dropdown is closed by default', () => {
        renderHeader({ onFetch: vi.fn(), onPull: vi.fn(), onPush: vi.fn() });
        expect(screen.queryByTestId('git-sync-dropdown')).toBeNull();
    });

    it('opens dropdown when chevron is clicked', () => {
        renderHeader({ onFetch: vi.fn(), onPull: vi.fn(), onPush: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        expect(screen.getByTestId('git-sync-dropdown')).toBeTruthy();
    });

    it('closes dropdown on second chevron click', () => {
        renderHeader({ onFetch: vi.fn(), onPull: vi.fn(), onPush: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        expect(screen.queryByTestId('git-sync-dropdown')).toBeNull();
    });

    it('closes dropdown on outside click', () => {
        renderHeader({ onFetch: vi.fn(), onPull: vi.fn(), onPush: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        expect(screen.getByTestId('git-sync-dropdown')).toBeTruthy();
        fireEvent.mouseDown(document.body);
        expect(screen.queryByTestId('git-sync-dropdown')).toBeNull();
    });
});

// ── Dropdown items ─────────────────────────────────────────────────────────────

describe('dropdown items', () => {
    it('shows fetch, pull, push items when all handlers provided', () => {
        renderHeader({ onFetch: vi.fn(), onPull: vi.fn(), onPush: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        expect(screen.getByTestId('git-fetch-btn')).toBeTruthy();
        expect(screen.getByTestId('git-pull-btn')).toBeTruthy();
        expect(screen.getByTestId('git-push-btn')).toBeTruthy();
    });

    it('omits fetch item when onFetch is not provided', () => {
        renderHeader({ onPull: vi.fn(), onPush: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        expect(screen.queryByTestId('git-fetch-btn')).toBeNull();
        expect(screen.getByTestId('git-pull-btn')).toBeTruthy();
        expect(screen.getByTestId('git-push-btn')).toBeTruthy();
    });

    it('omits push item when onPush is not provided', () => {
        renderHeader({ onFetch: vi.fn(), onPull: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        expect(screen.getByTestId('git-fetch-btn')).toBeTruthy();
        expect(screen.getByTestId('git-pull-btn')).toBeTruthy();
        expect(screen.queryByTestId('git-push-btn')).toBeNull();
    });
});

// ── Action invocation ──────────────────────────────────────────────────────────

describe('action invocation', () => {
    it('primary button triggers onPull', () => {
        const onPull = vi.fn();
        renderHeader({ onPull });
        fireEvent.click(screen.getByTestId('git-sync-primary-btn'));
        expect(onPull).toHaveBeenCalledOnce();
    });

    it('clicking fetch in dropdown triggers onFetch and closes dropdown', () => {
        const onFetch = vi.fn();
        renderHeader({ onFetch, onPull: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        fireEvent.click(screen.getByTestId('git-fetch-btn'));
        expect(onFetch).toHaveBeenCalledOnce();
        expect(screen.queryByTestId('git-sync-dropdown')).toBeNull();
    });

    it('clicking pull in dropdown triggers onPull and closes dropdown', () => {
        const onPull = vi.fn();
        renderHeader({ onPull });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        fireEvent.click(screen.getByTestId('git-pull-btn'));
        expect(onPull).toHaveBeenCalledOnce();
        expect(screen.queryByTestId('git-sync-dropdown')).toBeNull();
    });

    it('clicking push in dropdown triggers onPush and closes dropdown', () => {
        const onPush = vi.fn();
        renderHeader({ onPull: vi.fn(), onPush });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        fireEvent.click(screen.getByTestId('git-push-btn'));
        expect(onPush).toHaveBeenCalledOnce();
        expect(screen.queryByTestId('git-sync-dropdown')).toBeNull();
    });
});

// ── Disabled state during operation ───────────────────────────────────────────

describe('disabled state', () => {
    it('disables primary button while fetching', () => {
        renderHeader({ onPull: vi.fn(), fetching: true });
        expect((screen.getByTestId('git-sync-primary-btn') as HTMLButtonElement).disabled).toBe(true);
    });

    it('disables primary button while pulling', () => {
        renderHeader({ onPull: vi.fn(), pulling: true });
        expect((screen.getByTestId('git-sync-primary-btn') as HTMLButtonElement).disabled).toBe(true);
    });

    it('disables primary button while pushing', () => {
        renderHeader({ onPull: vi.fn(), pushing: true });
        expect((screen.getByTestId('git-sync-primary-btn') as HTMLButtonElement).disabled).toBe(true);
    });

    it('disables chevron button while actioning', () => {
        renderHeader({ onPull: vi.fn(), pulling: true });
        expect((screen.getByTestId('git-sync-dropdown-toggle') as HTMLButtonElement).disabled).toBe(true);
    });

    it('shows spinner icon while actioning', () => {
        renderHeader({ onPull: vi.fn(), pulling: true });
        const primaryBtn = screen.getByTestId('git-sync-primary-btn');
        expect(primaryBtn.querySelector('.git-refresh-spin')).toBeTruthy();
    });

    it('disables refresh button while refreshing', () => {
        renderHeader({ refreshing: true });
        expect((screen.getByTestId('git-refresh-btn') as HTMLButtonElement).disabled).toBe(true);
    });

    it('spins refresh icon while refreshing', () => {
        renderHeader({ refreshing: true });
        const icon = screen.getByTestId('git-refresh-icon');
        expect(icon.getAttribute('class')).toContain('git-refresh-spin');
    });
});

// ── Last refreshed timestamp ──────────────────────────────────────────────────

describe('last refreshed timestamp', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('does NOT render timestamp when lastRefreshedAt is null', () => {
        renderHeader({ lastRefreshedAt: null });
        expect(screen.queryByTestId('git-last-refreshed')).toBeNull();
    });

    it('does NOT render timestamp when lastRefreshedAt is undefined', () => {
        renderHeader();
        expect(screen.queryByTestId('git-last-refreshed')).toBeNull();
    });

    it('renders "just now" when lastRefreshedAt is recent', () => {
        vi.setSystemTime(new Date('2026-04-02T12:00:00Z'));
        renderHeader({ lastRefreshedAt: Date.now() - 5_000 });
        const el = screen.getByTestId('git-last-refreshed');
        expect(el.textContent).toBe('just now');
    });

    it('renders relative time for older timestamps', () => {
        vi.setSystemTime(new Date('2026-04-02T12:00:00Z'));
        renderHeader({ lastRefreshedAt: Date.now() - 5 * 60_000 });
        const el = screen.getByTestId('git-last-refreshed');
        expect(el.textContent).toBe('5m ago');
    });

    it('shows full datetime as tooltip', () => {
        const ts = Date.now();
        renderHeader({ lastRefreshedAt: ts });
        const el = screen.getByTestId('git-last-refreshed');
        expect(el.getAttribute('title')).toBe(new Date(ts).toLocaleString());
    });

    it('live-updates the displayed text every 30 seconds', () => {
        vi.setSystemTime(new Date('2026-04-02T12:00:00Z'));
        const ts = Date.now();
        renderHeader({ lastRefreshedAt: ts });
        const el = screen.getByTestId('git-last-refreshed');
        expect(el.textContent).toBe('just now');

        act(() => { vi.advanceTimersByTime(2 * 60_000); });
        expect(el.textContent).toBe('2m ago');

        // Advance another 3 minutes (total 5m)
        act(() => { vi.advanceTimersByTime(3 * 60_000); });
        expect(el.textContent).toBe('5m ago');
    });
});

// ── Auto-pull control integration ─────────────────────────────────────────────

describe('auto-pull control', () => {
    it('does NOT render the control when onAutoPullChange is omitted', () => {
        renderHeader({ onPull: vi.fn() });
        expect(screen.queryByTestId('git-autopull-control')).toBeNull();
    });

    it('renders the control when onAutoPullChange is provided', () => {
        renderHeader({ onPull: vi.fn(), onAutoPullChange: vi.fn() });
        expect(screen.getByTestId('git-autopull-control')).toBeTruthy();
    });

    it('shows "Off" when no autoPull value is supplied', () => {
        renderHeader({ onAutoPullChange: vi.fn() });
        expect(screen.getByTestId('git-autopull-current').textContent).toBe('Off');
    });

    it('reflects the persisted autoPull value on the toggle', () => {
        renderHeader({ onAutoPullChange: vi.fn(), autoPull: { enabled: true, intervalMinutes: 15 } });
        expect(screen.getByTestId('git-autopull-current').textContent).toBe('15m');
    });

    it('forwards a preset selection to onAutoPullChange', () => {
        const onAutoPullChange = vi.fn();
        renderHeader({ onAutoPullChange });
        fireEvent.click(screen.getByTestId('git-autopull-toggle'));
        fireEvent.click(screen.getByTestId('git-autopull-option-60'));
        expect(onAutoPullChange).toHaveBeenCalledWith({ enabled: true, intervalMinutes: 60 });
    });
});

// ── Compact variant (toolbar hoisted into the split-workspace header) ─────────

describe('compact variant', () => {
    it('root swaps the strip chrome for the slim single-row skin', () => {
        renderHeader({ compact: true });
        const root = screen.getByTestId('git-panel-header');
        expect(root.className).toContain('git-panel-header--compact');
        expect(root.className).not.toContain('sticky');
        expect(root.className).not.toContain('min-h-[38px]');
        expect(root.className).not.toContain('border-b');
    });

    it('default rendering keeps the full strip chrome (regression)', () => {
        renderHeader();
        const root = screen.getByTestId('git-panel-header');
        expect(root.className).not.toContain('git-panel-header--compact');
        expect(root.className).toContain('sticky');
        expect(root.className).toContain('min-h-[38px]');
    });

    it('keeps every control reachable in compact: pill, ahead badge, sync split, refresh', () => {
        renderHeader({ compact: true, ahead: 8, onPull: vi.fn(), onFetch: vi.fn() });
        expect(screen.getByTestId('git-branch-pill').textContent).toContain('main');
        expect(screen.getByTestId('git-ahead-count').textContent).toBe('↑8');
        expect(screen.getByTestId('git-sync-split-btn')).toBeTruthy();
        expect(screen.getByTestId('git-refresh-btn')).toBeTruthy();
    });

    it('shortens the relative timestamp in compact ("5m", not "5m ago"), tooltip keeps the full datetime', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-04-02T12:00:00Z'));
            const ts = Date.now() - 5 * 60_000;
            renderHeader({ compact: true, lastRefreshedAt: ts });
            const el = screen.getByTestId('git-last-refreshed');
            expect(el.textContent).toBe('5m');
            expect(el.getAttribute('title')).toBe(new Date(ts).toLocaleString());
        } finally {
            vi.useRealTimers();
        }
    });

    it('leaves non-suffixed relative times ("just now") untouched in compact', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-04-02T12:00:00Z'));
            renderHeader({ compact: true, lastRefreshedAt: Date.now() - 5_000 });
            expect(screen.getByTestId('git-last-refreshed').textContent).toBe('just now');
        } finally {
            vi.useRealTimers();
        }
    });

    it('dropdown still opens from the compact split button', () => {
        renderHeader({ compact: true, onPull: vi.fn(), onFetch: vi.fn(), onPush: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        expect(screen.getByTestId('git-sync-dropdown')).toBeTruthy();
        expect(screen.getByTestId('git-fetch-btn')).toBeTruthy();
        expect(screen.getByTestId('git-push-btn')).toBeTruthy();
    });
});

// ── Repo-group "Pull all" ──────────────────────────────────────────────────────

describe('pull all (repo group)', () => {
    it('is hidden without the pullAll prop', () => {
        renderHeader({ onPull: vi.fn() });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        expect(screen.queryByTestId('git-pull-all-btn')).toBeNull();
    });

    it('shows the member count and calls onClick', () => {
        const onClick = vi.fn();
        renderHeader({ onPull: vi.fn(), pullAll: { count: 9, running: false, onClick } });
        fireEvent.click(screen.getByTestId('git-sync-dropdown-toggle'));
        const item = screen.getByTestId('git-pull-all-btn');
        expect(item.textContent).toContain('Pull all 9 repos');
        fireEvent.click(item);
        expect(onClick).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('git-sync-dropdown')).toBeNull();
    });

    it('spins the Pull button and disables the menu while running', () => {
        renderHeader({ onPull: vi.fn(), pullAll: { count: 3, running: true, onClick: vi.fn() } });
        const primary = screen.getByTestId('git-sync-primary-btn') as HTMLButtonElement;
        expect(primary.disabled).toBe(true);
        expect(primary.querySelector('.git-refresh-spin')).toBeTruthy();
        expect((screen.getByTestId('git-sync-dropdown-toggle') as HTMLButtonElement).disabled).toBe(true);
    });
});
