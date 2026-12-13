/**
 * AC-01/AC-02 — admin is an overlay dialog, not a page.
 *
 * Clicking the gear must open `#admin-dialog` over the current view without
 * unmounting it, and closing must restore the hash the user came from. The
 * underlying view is mocked with a mount counter so "stayed mounted" is
 * asserted directly rather than inferred from markup.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent } from '@testing-library/react';
import { useEffect } from 'react';

import { mockViewport } from '../../helpers/viewport-mock';
import { renderWithProviders } from '../test-utils';
import { useApp } from '../../../src/react/contexts/AppContext';

// ── Mocks: keep the test about wiring, not about the heavy real views ──

let reposMountCount = 0;

vi.mock('../../../src/react/repos', () => ({
    ReposView: () => {
        useEffect(() => {
            reposMountCount += 1;
        }, []);
        return <div data-testid="repos-view-stub">repos</div>;
    },
}));

vi.mock('../../../src/react/admin/AdminPanel', () => ({
    AdminPanel: () => <div id="view-admin">admin</div>,
}));

// The cluster itself needs the full app-shell provider tree; this test is about
// how many docks are on screen, not what they contain.
vi.mock('../../../src/react/layout/StatusActions', () => ({
    StatusActions: () => <div data-testid="status-actions-stub" />,
}));

import { Router } from '../../../src/react/layout/Router';
import { GlobalStatusDock } from '../../../src/react/layout/GlobalStatusDock';
import { AdminDialog } from '../../../src/react/admin/AdminDialog';
import { useAdminDialogRoute } from '../../../src/react/admin/useAdminDialogRoute';
import {
    ADMIN_SHELL_TABS,
    DEFAULT_NON_ADMIN_HASH,
    isAdminShellHash,
    isAdminShellTab,
    resolveAdminCloseHash,
} from '../../../src/react/admin/adminDialogRoute';

/** Minimal stand-in for App's shell: a gear, the router, and the dialog host. */
function Harness() {
    const admin = useAdminDialogRoute();
    return (
        <>
            <button data-testid="gear" onClick={() => { window.location.hash = '#admin'; }}>⚙</button>
            <Router />
            <AdminDialog open={admin.open} onClose={admin.close} />
        </>
    );
}

/**
 * Drive a hash change the way the browser does (assignment + hashchange).
 * Wrapped in `act` because the resulting router dispatch happens outside React's
 * event system, so without it the re-render hasn't flushed when we assert.
 */
function setHash(hash: string) {
    act(() => {
        window.location.hash = hash;
        window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
}

beforeEach(() => {
    reposMountCount = 0;
    window.location.hash = '';
    mockViewport(1280);
});

afterEach(() => {
    window.location.hash = '';
});

describe('adminDialogRoute (pure)', () => {
    it('claims admin plus every tool route the admin shell embeds', () => {
        expect([...ADMIN_SHELL_TABS].sort()).toEqual(
            ['admin', 'dreams-admin', 'logs', 'servers', 'skills', 'stats'],
        );
    });

    it('isAdminShellTab only matches admin-shell tabs', () => {
        expect(isAdminShellTab('admin')).toBe(true);
        expect(isAdminShellTab('logs')).toBe(true);
        expect(isAdminShellTab('repos')).toBe(false);
        expect(isAdminShellTab(null)).toBe(false);
    });

    it('isAdminShellHash recognises admin deep links', () => {
        expect(isAdminShellHash('#admin')).toBe(true);
        expect(isAdminShellHash('#admin/settings/appearance')).toBe(true);
        expect(isAdminShellHash('#admin/database/processes?page=2')).toBe(true);
        expect(isAdminShellHash('#logs')).toBe(true);
        expect(isAdminShellHash('#repos/my-repo/chats')).toBe(false);
        expect(isAdminShellHash('')).toBe(false);
    });

    it('resolveAdminCloseHash restores the previous route, else the app default', () => {
        expect(resolveAdminCloseHash('#repos/my-repo/chats/t1')).toBe('#repos/my-repo/chats/t1');
        expect(resolveAdminCloseHash('repos/my-repo')).toBe('#repos/my-repo');
        // Cold deep link — nothing to go back to.
        expect(resolveAdminCloseHash('')).toBe(DEFAULT_NON_ADMIN_HASH);
        expect(resolveAdminCloseHash(null)).toBe(DEFAULT_NON_ADMIN_HASH);
        // Never bounce back into another admin hash.
        expect(resolveAdminCloseHash('#admin/settings')).toBe(DEFAULT_NON_ADMIN_HASH);
    });
});

describe('admin dialog routing', () => {
    it('gear click opens the dialog and leaves the underlying route mounted', () => {
        const { getByTestId, unmount } = renderWithProviders(<Harness />);

        expect(document.getElementById('admin-dialog')).toBeNull();
        expect(getByTestId('repos-view-stub')).toBeTruthy();
        expect(reposMountCount).toBe(1);

        fireEvent.click(getByTestId('gear'));
        act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });

        expect(document.getElementById('admin-dialog')).not.toBeNull();
        // AC-01: the page behind is still there, and was never remounted.
        expect(getByTestId('repos-view-stub')).toBeTruthy();
        expect(reposMountCount).toBe(1);

        unmount();
    });

    it('closing restores the hash the user came from', () => {
        setHash('#repos/my-repo/chats');
        const { getByTestId, unmount } = renderWithProviders(<Harness />);

        setHash('#admin/settings/appearance');
        expect(document.getElementById('admin-dialog')).not.toBeNull();

        fireEvent.click(getByTestId('dialog-close-btn'));
        expect(window.location.hash).toBe('#repos/my-repo/chats');

        unmount();
    });

    it('closing a cold deep link falls back to the default route', () => {
        setHash('#admin/database/processes?page=2');
        const { getByTestId, unmount } = renderWithProviders(<Harness />);

        expect(document.getElementById('admin-dialog')).not.toBeNull();
        // AC-02: no blank screen behind a cold deep link.
        expect(getByTestId('repos-view-stub')).toBeTruthy();

        fireEvent.click(getByTestId('dialog-close-btn'));
        expect(window.location.hash).toBe(DEFAULT_NON_ADMIN_HASH);

        unmount();
    });

    it('every admin-shell tool hash opens the dialog over the page', () => {
        const { getByTestId, unmount } = renderWithProviders(<Harness />);

        for (const hash of ['#skills', '#logs', '#stats', '#servers', '#dreams-admin']) {
            setHash(hash);
            expect(document.getElementById('admin-dialog'), `${hash} should open the dialog`).not.toBeNull();
            expect(getByTestId('repos-view-stub')).toBeTruthy();
        }
        expect(reposMountCount).toBe(1);

        unmount();
    });

    it('Escape closes the dialog', () => {
        setHash('#repos/my-repo/chats');
        const { unmount } = renderWithProviders(<Harness />);

        setHash('#admin');
        expect(document.getElementById('admin-dialog')).not.toBeNull();

        fireEvent.keyDown(document, { key: 'Escape' });
        expect(window.location.hash).toBe('#repos/my-repo/chats');

        unmount();
    });

    it('keeps exactly one status dock on screen while the dialog is open (AC-03)', () => {
        // The page behind the dialog owns the dock now; the admin sidebar docks
        // none (see AdminPanel-status-footer). Standing the global dock down on
        // admin hashes — as it used to — would leave the page with none at all.
        setHash('#repos');
        const { queryAllByTestId, unmount } = renderWithProviders(
            <>
                <Harness />
                <GlobalStatusDock />
            </>,
        );

        expect(queryAllByTestId('global-status-dock')).toHaveLength(1);
        setHash('#admin/settings/appearance');
        expect(document.getElementById('admin-dialog')).not.toBeNull();
        expect(queryAllByTestId('global-status-dock')).toHaveLength(1);

        unmount();
    });

    it('the Router no longer renders the admin shell as a page', () => {
        setHash('#admin');
        const { unmount } = renderWithProviders(<Router />);

        expect(document.getElementById('view-admin')).toBeNull();
        expect(document.querySelector('[data-testid="repos-view-stub"]')).not.toBeNull();

        unmount();
    });
});

/**
 * The Projects look doesn't mount the classic Router, which is what syncs the
 * hash into `activeTab`. The dialog must still open and close from the hash.
 */
function ShellHarness({ classic }: { classic: boolean }) {
    const admin = useAdminDialogRoute();
    return (
        <>
            <button data-testid="gear" onClick={() => { window.location.hash = '#admin'; }}>⚙</button>
            {classic ? <Router /> : <div data-testid="projects-shell-stub" />}
            <AdminDialog open={admin.open} onClose={admin.close} />
        </>
    );
}

describe('admin dialog in the Projects look (no Router)', () => {
    it('opens from the gear and closes again', () => {
        setHash('#repos/my-repo/chats');
        const { getByTestId, unmount } = renderWithProviders(<ShellHarness classic={false} />);
        expect(document.getElementById('admin-dialog')).toBeNull();

        setHash('#admin');
        expect(document.getElementById('admin-dialog')).not.toBeNull();

        fireEvent.click(getByTestId('dialog-close-btn'));
        act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
        expect(window.location.hash).toBe('#repos/my-repo/chats');
        expect(document.getElementById('admin-dialog')).toBeNull();

        unmount();
    });

    it('closes after switching from the classic look to the Projects look while open', () => {
        setHash('#repos/my-repo/chats');
        const { getByTestId, rerender, unmount } = renderWithProviders(<ShellHarness classic />);

        setHash('#admin/settings/appearance');
        expect(document.getElementById('admin-dialog')).not.toBeNull();

        // The look toggle lives in Admin settings: the Router unmounts while
        // the dialog stays open with activeTab still on 'admin'.
        rerender(<ShellHarness classic={false} />);
        expect(getByTestId('projects-shell-stub')).toBeTruthy();
        expect(document.getElementById('admin-dialog')).not.toBeNull();

        fireEvent.click(getByTestId('dialog-close-btn'));
        act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
        expect(window.location.hash).toBe('#repos/my-repo/chats');
        expect(document.getElementById('admin-dialog')).toBeNull();

        unmount();
    });
});

describe('admin dialog keeps activeTab in step with the hash', () => {
    function TabProbe() {
        const { state } = useApp();
        return <div data-testid="active-tab">{state.activeTab}</div>;
    }

    it('leaving an admin tool hash for #repos lands on the repos tab (classic look)', () => {
        setHash('#repos');
        const { getByTestId, unmount } = renderWithProviders(<><Harness /><TabProbe /></>);

        setHash('#logs');
        expect(getByTestId('active-tab').textContent).toBe('logs');

        setHash('#repos');
        expect(document.getElementById('admin-dialog')).toBeNull();
        expect(getByTestId('active-tab').textContent).toBe('repos');

        unmount();
    });
});

/**
 * Bug: in the Projects look nothing synced `#admin/<section>` into
 * `activeAdminSubTab` (only the classic Router did), so Back/Forward and
 * section links changed the URL but left the dialog on the old section.
 */
describe('admin dialog keeps the admin section in step with the hash (no Router)', () => {
    function SubTabProbe() {
        const { state } = useApp();
        return (
            <>
                <div data-testid="admin-sub-tab">{state.activeAdminSubTab}</div>
                <div data-testid="admin-db-link">{`${state.adminDbTable}|${state.adminDbPage}|${state.adminDbSort}|${state.adminDbOrder}`}</div>
            </>
        );
    }

    it('follows section changes and Back/Forward-style hash moves', () => {
        setHash('#repos/my-repo/chats');
        const { getByTestId, unmount } = renderWithProviders(<><ShellHarness classic={false} /><SubTabProbe /></>);

        setHash('#admin/data');
        expect(getByTestId('admin-sub-tab').textContent).toBe('data');

        setHash('#admin/plugins');
        expect(getByTestId('admin-sub-tab').textContent).toBe('plugins');

        // Back to the earlier section.
        setHash('#admin/data');
        expect(getByTestId('admin-sub-tab').textContent).toBe('data');

        // Bare #admin (and unknown sections) land on Settings, as the Router does.
        setHash('#admin');
        expect(getByTestId('admin-sub-tab').textContent).toBe('settings');

        unmount();
    });

    it('opens a #admin/database/<table> link on the Database section with its deep link', () => {
        setHash('#repos/my-repo/chats');
        const { getByTestId, unmount } = renderWithProviders(<><ShellHarness classic={false} /><SubTabProbe /></>);

        setHash('#admin/database/processes?page=3&sort=id&order=desc');
        expect(getByTestId('admin-sub-tab').textContent).toBe('database');
        expect(getByTestId('admin-db-link').textContent).toBe('processes|3|id|desc');

        unmount();
    });
});
