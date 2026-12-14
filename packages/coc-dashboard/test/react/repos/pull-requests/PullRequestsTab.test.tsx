import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';

vi.mock('../../../../src/react/features/pull-requests/PullRequestDetail', () => ({
    PullRequestDetail: (props: any) => <div data-testid="pr-detail-owner" data-destination={props.attachmentDestinationId} data-workspace={props.workspaceId} />,
}));

const configMock = vi.hoisted(() => ({
    focusedDiffEnabled: true,
}));

const prefsMocks = vi.hoisted(() => ({
    getWorkspacePreferences: vi.fn().mockResolvedValue({}),
    patchWorkspacePreferences: vi.fn().mockResolvedValue(undefined),
}));

// Mock getApiBase so fetch URLs are predictable.
vi.mock('../../../../src/react/utils/config', () => ({
    isComposerWordHintEnabled: () => false,
    isVoiceDictationEnabled: () => false,
    DASHBOARD_CONFIG_UPDATED_EVENT: 'coc-dashboard-config-updated',
    isContainerMode: () => false,
    getApiBase: () => '',
    isRalphEnabled: () => false,
    isFocusedDiffEnabled: () => configMock.focusedDiffEnabled,
    getActiveProvider: () => 'copilot',
    getDefaultProvider: () => 'copilot',
    getConfiguredDefaultProvider: () => 'copilot',
    isAutoAgentProviderRoutingEnabled: () => false,
    isSentinelEnabled: () => false,
    isCronEnabled: () => false,
    isCanvasEnabled: () => false,
    isEffortLevelsEnabled: () => false,
    isChatStyleSelectorEnabled: () => false,
    getDefaultChatStyle: () => 'default',
    isSessionContextAttachmentsEnabled: () => false,
    isCommitChatLensEnabled: () => false,
    getCommitChatLensDormantMode: () => 'ghost' as const,
}));

// Mock AppContext to avoid full context setup.
const mockDispatch = vi.fn();
let mockSelectedPrId: number | string | null = null;
let mockWorkspaces: Array<{ id: string; remoteUrl?: string }> = [];
vi.mock('../../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: { workspaces: mockWorkspaces }, dispatch: mockDispatch }),
}));

vi.mock('../../../../src/react/hooks/preferences/preferencesApi', () => ({
    getWorkspacePreferences: prefsMocks.getWorkspacePreferences,
    patchWorkspacePreferences: prefsMocks.patchWorkspacePreferences,
}));

// Default to desktop layout.
vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true }),
}));

vi.mock('../../../../src/react/hooks/ui/useResizablePanel', () => ({
    useResizablePanel: () => ({
        width: 288,
        isDragging: false,
        handleMouseDown: vi.fn(),
        handleTouchStart: vi.fn(),
        resetWidth: vi.fn(),
    }),
}));

const makePr = (overrides: Partial<any> = {}) => ({
    id: 1,
    number: 1,
    title: 'Fix bug',
    sourceBranch: 'feature/fix',
    targetBranch: 'main',
    status: 'open',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    author: { displayName: 'Alice' },
    reviewers: [],
    ...overrides,
});

const makeRecentEntry = (overrides: Partial<any> = {}) => ({
    workspaceId: 'ws-1',
    repoId: 'repo-1',
    number: 1,
    title: 'Fix bug',
    openedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
});

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number; statusText?: string } = {}) {
    return {
        ok: init.ok ?? true,
        status: init.status ?? 200,
        statusText: init.statusText ?? '',
        headers: { get: () => 'application/json' },
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
    } as any;
}

function mockFetchOk(pullRequests: any[], extra: Record<string, unknown> = {}) {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse({ pullRequests, entries: [], ...extra }));
}

function mockFetchError(status: number, body: object) {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse(body, { ok: false, status }));
}

function mockFetchNetworkError() {
    global.fetch = vi.fn().mockRejectedValue(new Error('Network failure'));
}

async function renderTab(props: Partial<any> = {}, ownerContext: any = null) {
    const { PullRequestsTab } = await import(
        '../../../../src/react/features/pull-requests/PullRequestsTab'
    );
    const { WorkResourceNavigationContext } = await import('../../../../src/react/features/repo-detail/unified-right-panel/workResourceNavigation');
    const { WorkspaceOwnerContext } = await import('../../../../src/react/repos/workspaceOwnerContext');
    const tab = { kind: 'pull-requests', ownerWorkspaceId: 'ws-1', workPath: mockSelectedPrId == null ? undefined : `${mockSelectedPrId}/overview` } as any;
    return render(<PullRequestsTab repoId="repo-1" workspaceId="ws-1" {...props} />, {
        wrapper: ({ children }) => <WorkspaceOwnerContext.Provider value={ownerContext}>
            <WorkResourceNavigationContext.Provider value={{ scopeId: ownerContext?.selectionId ?? 'repo-1', tab }}>{children}</WorkResourceNavigationContext.Provider>
        </WorkspaceOwnerContext.Provider>,
    });
}

beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    prefsMocks.getWorkspacePreferences.mockResolvedValue({});
    prefsMocks.patchWorkspacePreferences.mockResolvedValue(undefined);
    configMock.focusedDiffEnabled = true;
    mockDispatch.mockReset();
    mockSelectedPrId = null;
    mockWorkspaces = [];
});

// ── Loading state ──────────────────────────────────────────────────────────────

describe('loading state', () => {
    it('shows loading spinner while fetch is pending', async () => {
        global.fetch = vi.fn().mockReturnValue(new Promise(() => {})); // never resolves
        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('loading-spinner')).toBeInTheDocument();
    });
});

// ── Successful fetch ───────────────────────────────────────────────────────────

describe('successful fetch', () => {
    it('renders PR rows after fetch resolves', async () => {
        mockFetchOk([makePr({ id: 1, title: 'PR One' }), makePr({ id: 2, title: 'PR Two' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(2));
        expect(screen.getByText('PR One')).toBeInTheDocument();
        expect(screen.getByText('PR Two')).toBeInTheDocument();
    });

    it('loads recent-opened PRs through canonical origin routes', async () => {
        const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ pullRequests: [], entries: [] }));
        global.fetch = fetchMock;

        await act(async () => {
            await renderTab({ remoteUrl: 'https://github.com/Org/Repo.git' });
        });

        await waitFor(() => expect(fetchMock.mock.calls.some(call =>
            String(call[0]).includes('/origins/gh_org_repo/pull-requests/recent-opened') &&
            String(call[0]).includes('workspaceId=ws-1') &&
            String(call[0]).includes('repoId=repo-1'),
        )).toBe(true));
        expect(fetchMock.mock.calls.some(call => String(call[0]).includes('coworker-roster'))).toBe(false);
        expect(fetchMock.mock.calls.some(call =>
            String(call[0]).includes('/repos/repo-1/pull-requests/recent-opened'),
        )).toBe(false);
    });

    it('renders the PR queue header with title and collapse toggle', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        const header = screen.getByTestId('pr-queue-header');
        expect(header).toBeInTheDocument();
        expect(header.textContent).toContain('PR queue');
        expect(screen.getByTestId('pr-queue-toggle')).toBeInTheDocument();
    });

    it('renders the search input, refresh, and select controls', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('search-input')).toBeInTheDocument();
        expect(screen.getByTestId('refresh-button')).toBeInTheDocument();
        expect(screen.getByTestId('select-mode-button')).toBeInTheDocument();
    });

    it('renders the queue filter pills', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('pr-queue-filter-all')).toBeInTheDocument();
        expect(screen.getByTestId('pr-queue-filter-mine')).toBeInTheDocument();
        expect(screen.queryByTestId('pr-queue-filter-team')).not.toBeInTheDocument();
        expect(screen.getByTestId('pr-queue-filter-blocked')).toBeInTheDocument();
        expect(screen.getByTestId('pr-queue-filter-ready')).toBeInTheDocument();
    });

    it('does not render queue footer (removed)', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        expect(screen.queryByTestId('pr-queue-footer')).not.toBeInTheDocument();
    });

    it('shows empty state when no PRs returned', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('empty-state')).toBeInTheDocument());
    });

    it('hides load-more when last page has fewer than PAGE_SIZE items', async () => {
        mockFetchOk([makePr()]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.queryByTestId('load-more')).not.toBeInTheDocument());
    });
});

// ── Client-side filtering ──────────────────────────────────────────────────────

describe('client-side filtering', () => {
    it('filters PRs by search text without re-fetching', async () => {
        mockFetchOk([
            makePr({ id: 1, title: 'Fix login bug' }),
            makePr({ id: 2, title: 'Update readme' }),
        ]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(2));

        const callsBefore = (global.fetch as any).mock.calls.length;
        fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'login' } });
        expect(screen.getAllByTestId('pr-row')).toHaveLength(1);
        expect(screen.getByText('Fix login bug')).toBeInTheDocument();
        // No additional fetch
        expect((global.fetch as any).mock.calls.length).toBe(callsBefore);
    });

    it('shows no-results message when filters eliminate all items', async () => {
        mockFetchOk([makePr({ id: 1, title: 'Something' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(1));

        fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'nonexistent' } });
        expect(screen.getByTestId('no-results')).toBeInTheDocument();
    });
});

// ── Queue filter pills ─────────────────────────────────────────────────────────

describe('queue filter pills', () => {
    it('defaults to the "Mine" pill', async () => {
        mockFetchOk([makePr()]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(1));
        expect(screen.getByTestId('pr-queue-filter-mine').getAttribute('data-active')).toBe('true');
    });

    it('selecting the "All" pill triggers a re-fetch with scope=all', async () => {
        mockFetchOk([makePr()]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(1));
        await waitFor(() => expect((global.fetch as any).mock.calls.some((call: any[]) =>
            String(call[0]).includes('/recent-opened'),
        )).toBe(true));

        const secondFetch = vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ pullRequests: [makePr({ id: 2, title: 'All PR' })] }),
        } as any);
        global.fetch = secondFetch;

        await act(async () => {
            fireEvent.click(screen.getByTestId('pr-queue-filter-all'));
        });
        await waitFor(() => expect(secondFetch).toHaveBeenCalled());
        const fetchUrl = secondFetch.mock.calls[0][0] as string;
        expect(fetchUrl).toContain('scope=all');
        expect(screen.getByTestId('pr-queue-filter-all').getAttribute('data-active')).toBe('true');
    });

    it('"Mine" stays on scope=mine and does not refetch when re-clicked', async () => {
        mockFetchOk([makePr()]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(1));

        const callsBefore = (global.fetch as any).mock.calls.length;
        fireEvent.click(screen.getByTestId('pr-queue-filter-mine'));
        expect((global.fetch as any).mock.calls.length).toBe(callsBefore);
    });

    it('"Blocked" filters the list to PRs flagged as blocked', async () => {
        mockFetchOk([
            makePr({ id: 1, title: 'Ready', reviewers: [{ identity: { displayName: 'R' }, vote: 'approved' }] }),
            makePr({ id: 2, title: 'Blocked one', reviewers: [{ identity: { displayName: 'R' }, vote: 'waitingForAuthor' }] }),
        ]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('pr-queue-filter-blocked'));
        const remaining = screen.getAllByTestId('pr-row');
        expect(remaining).toHaveLength(1);
        expect(remaining[0].textContent).toContain('Blocked one');
    });

    it('"Ready" filters the list to PRs ready after checks', async () => {
        mockFetchOk([
            makePr({ id: 1, title: 'Ready one', reviewers: [{ identity: { displayName: 'R' }, vote: 'approved' }] }),
            makePr({ id: 2, title: 'Blocked', reviewers: [{ identity: { displayName: 'R' }, vote: 'waitingForAuthor' }] }),
        ]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(2));

        fireEvent.click(screen.getByTestId('pr-queue-filter-ready'));
        const remaining = screen.getAllByTestId('pr-row');
        expect(remaining).toHaveLength(1);
        expect(remaining[0].textContent).toContain('Ready one');
    });

    it('renders pill counts derived from the fetched list', async () => {
        mockFetchOk([
            makePr({ id: 1, title: 'A', reviewers: [{ identity: { displayName: 'R' }, vote: 'approved' }] }),
            makePr({ id: 2, title: 'B', reviewers: [{ identity: { displayName: 'R' }, vote: 'waitingForAuthor' }] }),
            makePr({ id: 3, title: 'C', reviewers: [{ identity: { displayName: 'R' }, vote: 'approved' }] }),
        ]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(3));

        expect(screen.getByTestId('pr-queue-filter-all').textContent).toContain('3');
        expect(screen.getByTestId('pr-queue-filter-mine').textContent).toContain('3');
        expect(screen.getByTestId('pr-queue-filter-blocked').textContent).toContain('1');
        expect(screen.getByTestId('pr-queue-filter-ready').textContent).toContain('2');
    });
});

// ── Flat list ──────────────────────────────────────────────────────

describe('flat list', () => {
    it('renders one flat list with no attention section headers', async () => {
        mockFetchOk([
            makePr({ id: 1, title: 'A', reviewers: [{ identity: { displayName: 'R' }, vote: 'waitingForAuthor' }] }),
            makePr({ id: 2, title: 'B', reviewers: [{ identity: { displayName: 'R' }, vote: 'approved' }] }),
        ]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(2));

        expect(screen.queryAllByTestId('pr-queue-group')).toHaveLength(0);
        expect(screen.queryByText('Needs review')).toBeNull();
        expect(screen.queryByText('Ready after checks')).toBeNull();
    });
});

// ── Load more ──────────────────────────────────────────────────────────────────

describe('load more', () => {
    it('shows load-more button when last page returned PAGE_SIZE (25) items', async () => {
        const prs = Array.from({ length: 25 }, (_, i) => makePr({ id: i + 1, title: `PR ${i + 1}` }));
        mockFetchOk(prs);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('load-more')).toBeInTheDocument());
    });

    it('appends additional PRs when load-more is clicked', async () => {
        const firstPage = Array.from({ length: 25 }, (_, i) => makePr({ id: i + 1, title: `PR ${i + 1}` }));
        const secondPage = [makePr({ id: 26, title: 'PR 26' })];
        global.fetch = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: firstPage }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }))
            .mockResolvedValueOnce(jsonResponse({ pullRequests: secondPage }));

        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(25));

        await act(async () => { fireEvent.click(screen.getByTestId('load-more')); });
        await waitFor(() => expect(screen.getAllByTestId('pr-row')).toHaveLength(26));
        expect(screen.getByText('PR 26')).toBeInTheDocument();
    });
});

// ── Unconfigured state (401) ───────────────────────────────────────────────────

describe('unconfigured state', () => {
    it('renders ProviderConfigPanel on 401 with unconfigured error', async () => {
        mockFetchError(401, { error: 'unconfigured', detected: 'github', remoteUrl: 'https://github.com/org/repo' });
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('provider-config-panel')).toBeInTheDocument());
        expect(screen.getAllByText(/github/i).length).toBeGreaterThan(0);
    });
});

// ── Error state ────────────────────────────────────────────────────────────────

describe('error state', () => {
    it('renders error message on non-401 fetch failure', async () => {
        mockFetchError(500, { message: 'Internal server error' });
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('error-message')).toBeInTheDocument());
        expect(screen.getByText('Internal server error')).toBeInTheDocument();
    });

    it('renders fallback error message on network failure', async () => {
        mockFetchNetworkError();
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('error-message')).toBeInTheDocument());
        expect(screen.getByText('Network failure')).toBeInTheDocument();
    });
});

// ── Row click ──────────────────────────────────────────────────────────────────

describe('row click', () => {
    it('opens the owner-qualified panel route with pr.number when a row is clicked', async () => {
        // number (42) is the sequential PR number; id (3395712046) is the GitHub DB id.
        mockFetchOk([makePr({ id: 3395712046, number: 42, title: 'My PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        fireEvent.click(screen.getByTestId('pr-row'));
        expect(window.location.hash).toContain('/panel/pull-requests/ws-1/42/overview');
        expect(window.location.hash).toContain('pull-requests/ws-1/42');
    });

    it('does NOT use the GitHub internal DB id in the hash (regression: pr detail 404)', async () => {
        // Regression guard: using pr.id (large DB id) as pull_number returns 404 from GitHub API.
        mockFetchOk([makePr({ id: 3395712046, number: 7, title: 'Regression PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        fireEvent.click(screen.getByTestId('pr-row'));
        // Must use the sequential number, never the large DB id.
        expect(window.location.hash).not.toContain('3395712046');
        expect(window.location.hash).toContain('pull-requests/ws-1/7');
        expect(window.location.hash).toContain('/panel/pull-requests/ws-1/7/overview');
    });

    it('falls back to pr.id when pr.number is absent', async () => {
        // ADO PRs or legacy data may omit number; id should be used as fallback.
        const prWithoutNumber = makePr({ id: 99, title: 'ADO PR' });
        delete prWithoutNumber.number;
        mockFetchOk([prWithoutNumber]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        fireEvent.click(screen.getByTestId('pr-row'));
        expect(window.location.hash).toContain('/panel/pull-requests/ws-1/99/overview');
        expect(window.location.hash).toContain('pull-requests/ws-1/99');
    });
});

// ── Split-panel layout ─────────────────────────────────────────────────────────

describe('split-panel layout', () => {
    it('renders pr-split-panel container', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('pr-split-panel')).toBeInTheDocument();
    });

    it('renders pr-list-panel and pr-detail-panel on desktop', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('pr-list-panel')).toBeInTheDocument();
        expect(screen.getByTestId('pr-detail-panel')).toBeInTheDocument();
    });

    it('renders pr-resize-handle on desktop', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('pr-resize-handle')).toBeInTheDocument();
    });

    it('shows pr-empty-state in right panel when no PR is selected', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-empty-state')).toBeInTheDocument());
        expect(screen.getByTestId('pr-empty-state').textContent).toContain('Select a pull request');
    });

    it('list panel remains in DOM after PR row click (no hidden toggle)', async () => {
        mockFetchOk([makePr({ id: 1, title: 'Test PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        fireEvent.click(screen.getByTestId('pr-row'));

        // List panel must still be in the DOM
        expect(screen.getByTestId('pr-list-panel')).toBeInTheDocument();
        expect(screen.getByTestId('pr-list')).toBeInTheDocument();
    });
});

// ── Queue collapse toggle ─────────────────────────────────────────────────────

describe('queue collapse toggle', () => {
    beforeEach(() => {
        try { localStorage.removeItem('pr-queue-collapsed'); } catch { /* ignore */ }
    });

    it('starts expanded by default', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        const header = screen.getByTestId('pr-queue-header');
        expect(header.getAttribute('data-collapsed')).toBe('false');
        expect(screen.getByTestId('pr-queue-toggle').getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByTestId('pr-queue-toggle').textContent).toContain('<');
    });

    it('collapses queue when toggle is clicked, hiding toolbar and filters', async () => {
        mockFetchOk([makePr({ id: 1, title: 'Hidden Title' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        await act(async () => { fireEvent.click(screen.getByTestId('pr-queue-toggle')); });

        const header = screen.getByTestId('pr-queue-header');
        expect(header.getAttribute('data-collapsed')).toBe('true');
        expect(screen.getByTestId('pr-queue-toggle').textContent).toContain('>');
        expect(screen.queryByTestId('search-input')).not.toBeInTheDocument();
        expect(screen.queryByTestId('refresh-button')).not.toBeInTheDocument();
        expect(screen.queryByTestId('select-mode-button')).not.toBeInTheDocument();
        expect(screen.queryByTestId('pr-queue-filter-all')).not.toBeInTheDocument();
        expect(screen.queryByTestId('pr-queue-footer')).not.toBeInTheDocument();
        expect(screen.queryByText('Hidden Title')).not.toBeInTheDocument();
    });

    it('renders compact PR rows that show only the state dot when collapsed', async () => {
        mockFetchOk([makePr({ id: 1, title: 'Compact PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        await act(async () => { fireEvent.click(screen.getByTestId('pr-queue-toggle')); });

        const row = screen.getByTestId('pr-row');
        expect(row.getAttribute('data-compact')).toBe('true');
        expect(screen.getByTestId('pr-state-dot')).toBeInTheDocument();
        expect(screen.queryByText('Compact PR')).not.toBeInTheDocument();
        expect(screen.queryByTestId('pr-risk-pill')).not.toBeInTheDocument();
    });

    it('hides the resize handle when collapsed', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('pr-resize-handle')).toBeInTheDocument();

        await act(async () => { fireEvent.click(screen.getByTestId('pr-queue-toggle')); });
        expect(screen.queryByTestId('pr-resize-handle')).not.toBeInTheDocument();
    });

    it('persists collapsed state across remounts via localStorage', async () => {
        mockFetchOk([]);
        const { unmount } = await renderTab();
        await act(async () => { fireEvent.click(screen.getByTestId('pr-queue-toggle')); });
        expect(screen.getByTestId('pr-queue-header').getAttribute('data-collapsed')).toBe('true');
        unmount();

        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('pr-queue-header').getAttribute('data-collapsed')).toBe('true');
    });

    it('restores expanded state when toggle is clicked again', async () => {
        mockFetchOk([makePr({ id: 1, title: 'Toggle PR' })]);
        await act(async () => { await renderTab(); });
        await act(async () => { fireEvent.click(screen.getByTestId('pr-queue-toggle')); });
        expect(screen.getByTestId('pr-queue-header').getAttribute('data-collapsed')).toBe('true');

        await act(async () => { fireEvent.click(screen.getByTestId('pr-queue-toggle')); });
        expect(screen.getByTestId('pr-queue-header').getAttribute('data-collapsed')).toBe('false');
        expect(screen.getByTestId('search-input')).toBeInTheDocument();
        expect(screen.getByTestId('pr-queue-filter-all')).toBeInTheDocument();
        expect(screen.getByText('Toggle PR')).toBeInTheDocument();
    });
});

// ── Batch mode toggle (Select button) ─────────────────────────────────────────

describe('batch mode toggle', () => {
    it('shows "Select" button in toolbar', async () => {
        mockFetchOk([makePr()]);
        await act(async () => { await renderTab(); });
        expect(screen.getByTestId('select-mode-button')).toBeInTheDocument();
        expect(screen.getByTestId('select-mode-button').textContent).toBe('Select');
    });

    it('reveals row checkboxes when Select is clicked in flat mode', async () => {
        mockFetchOk([makePr({ id: 1, title: 'Solo PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        expect(screen.queryByTestId('pr-row-checkbox')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('select-mode-button'));
        expect(screen.getByTestId('pr-row-checkbox')).toBeInTheDocument();
    });

    it('changes button label to "Cancel" when batch mode is active', async () => {
        mockFetchOk([makePr()]);
        await act(async () => { await renderTab(); });
        fireEvent.click(screen.getByTestId('select-mode-button'));
        expect(screen.getByTestId('select-mode-button').textContent).toBe('Cancel');
    });

    it('clicking Cancel clears selection and hides checkboxes', async () => {
        mockFetchOk([makePr({ id: 1, title: 'Solo PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        // Activate batch mode and select the PR
        fireEvent.click(screen.getByTestId('select-mode-button'));
        fireEvent.click(screen.getByTestId('pr-row-checkbox'));
        await waitFor(() => expect(screen.getByTestId('selection-count-bar')).toBeInTheDocument());

        // Cancel batch mode
        fireEvent.click(screen.getByTestId('select-mode-button'));

        await waitFor(() => expect(screen.queryByTestId('pr-row-checkbox')).not.toBeInTheDocument());
        expect(screen.queryByTestId('selection-count-bar')).not.toBeInTheDocument();
        expect(screen.getByTestId('select-mode-button').textContent).toBe('Select');
    });

    it('selection-count-bar only shows in batch mode', async () => {
        mockFetchOk([makePr({ id: 1, title: 'Solo PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        // Before batch mode: no count bar
        expect(screen.queryByTestId('selection-count-bar')).not.toBeInTheDocument();

        // Enable batch mode and select
        fireEvent.click(screen.getByTestId('select-mode-button'));
        fireEvent.click(screen.getByTestId('pr-row-checkbox'));
        await waitFor(() => expect(screen.getByTestId('selection-count-bar')).toHaveTextContent('1 PR selected'));
    });
});

// ── Active PR row highlight ────────────────────────────────────────────────────

describe('active PR row highlight', () => {
    it('marks the matching row isSelected when selectedPrId is a number (click-nav)', async () => {
        mockSelectedPrId = 42;
        mockFetchOk([makePr({ id: 1, number: 42, title: 'Active PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        const row = screen.getByTestId('pr-row');
        expect(row.className).toContain('bg-gray-100');
        expect(row.className).toContain('border-l-gray-500');
    });

    it('marks the matching row isSelected when selectedPrId is a string (URL deep-link)', async () => {
        // Router stores the PR id from the hash as a string via decodeURIComponent.
        mockSelectedPrId = '42';
        mockFetchOk([makePr({ id: 1, number: 42, title: 'Active PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        const row = screen.getByTestId('pr-row');
        expect(row.className).toContain('bg-gray-100');
        expect(row.className).toContain('border-l-gray-500');
    });

    it('does not mark a row selected when the id does not match', async () => {
        mockSelectedPrId = 99;
        mockFetchOk([makePr({ id: 1, number: 42, title: 'Other PR' })]);
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        const row = screen.getByTestId('pr-row');
        expect(row.className).not.toContain('bg-gray-100');
        expect(row.className).toContain('border-l-transparent');
    });
});

// ── Last sync time in header ──────────────────────────────────────────────────

describe('last sync time in header', () => {
    it('shows "Updated just now" inside the header when fetchedAt is recent', async () => {
        mockFetchOk([makePr()], { fetchedAt: Date.now() });
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        const header = screen.getByTestId('pr-queue-header');
        const badge = screen.getByTestId('fetched-at');
        expect(header.contains(badge)).toBe(true);
        expect(badge.textContent).toContain('Updated just now');
    });

    it('shows "Updated X min ago" when fetchedAt is older', async () => {
        mockFetchOk([makePr()], { fetchedAt: Date.now() - 5 * 60_000 });
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());

        expect(screen.getByTestId('fetched-at').textContent).toContain('5 min ago');
    });

    it('hides the sync time when queue is collapsed', async () => {
        mockFetchOk([makePr()], { fetchedAt: Date.now() });
        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByTestId('pr-row')).toBeInTheDocument());
        expect(screen.getByTestId('fetched-at')).toBeInTheDocument();

        await act(async () => { fireEvent.click(screen.getByTestId('pr-queue-toggle')); });
        expect(screen.queryByTestId('fetched-at')).not.toBeInTheDocument();
    });

    it('hides the sync time when fetchedAt is null (before first fetch)', async () => {
        mockFetchOk([], {});
        await act(async () => { await renderTab(); });
        expect(screen.queryByTestId('fetched-at')).not.toBeInTheDocument();
    });
});

// ── Open PR by number or URL ──────────────────────────────────────────────────

describe('open PR by number or URL', () => {
    beforeEach(() => {
        try { localStorage.removeItem('pr-queue-collapsed'); } catch { /* ignore */ }
    });

    it('renders the Open PR input row with placeholder and a disabled Open button when empty', async () => {
        mockFetchOk([]);
        await act(async () => { await renderTab(); });
        const input = screen.getByTestId('open-pr-input') as HTMLInputElement;
        const button = screen.getByTestId('open-pr-button') as HTMLButtonElement;
        expect(input.placeholder).toMatch(/PR/i);
        expect(button).toBeDisabled();
        expect(screen.queryByTestId('recent-opened-prs')).not.toBeInTheDocument();
    });

    it('renders populated recent entries below the Open PR input', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 42, title: 'Recently reopened PR' })],
            }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });

        await waitFor(() => expect(screen.getByTestId('recent-opened-prs')).toBeInTheDocument());
        expect(screen.getByText('Recently reopened PR')).toBeInTheDocument();
        expect(screen.getByText('#42')).toBeInTheDocument();
    });

    it('clicking a recent entry validates and opens that PR overview', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 8, title: 'Recent click target' })],
            }))
            .mockResolvedValueOnce(jsonResponse({ id: 8, number: 8, title: 'Recent click target' }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByText('Recent click target')).toBeInTheDocument());

        await act(async () => {
            fireEvent.click(screen.getByTestId('recent-opened-pr-entry'));
        });

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
        expect(String(fetchMock.mock.calls[2][0])).toContain('/origins/local_ws-1/pull-requests/8');
        expect(String(fetchMock.mock.calls[2][0])).toContain('workspaceId=ws-1');
        expect(String(fetchMock.mock.calls[2][0])).toContain('repoId=repo-1');
        expect(window.location.hash).toContain('#repos/repo-1/panel/pull-requests/ws-1/8/overview');
    });

    it('hides recent entries when the queue rail is collapsed', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 24, title: 'Collapsed recent PR' })],
            }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByText('Collapsed recent PR')).toBeInTheDocument());

        await act(async () => { fireEvent.click(screen.getByTestId('pr-queue-toggle')); });

        expect(screen.queryByTestId('recent-opened-prs')).not.toBeInTheDocument();
    });

    it('opens a PR by bare number on Enter, validating through the origin detail API first', async () => {
        const fetchMock = vi.fn()
            // initial list fetch
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            // recent-opened fetch
            .mockResolvedValueOnce(jsonResponse({ entries: [] }))
            // open-pr validation fetch
            .mockResolvedValueOnce(jsonResponse({
                id: 7,
                number: 7,
                title: 'Validated PR',
                url: 'https://github.com/acme/web/pull/7?notification=1',
            }))
            // recent-opened record fetch
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 7, title: 'Validated PR', webUrl: 'https://github.com/acme/web/pull/7' })],
            }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        const input = screen.getByTestId('open-pr-input');
        fireEvent.change(input, { target: { value: '7' } });

        await act(async () => {
            fireEvent.keyDown(input, { key: 'Enter' });
        });

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
        expect(String(fetchMock.mock.calls[2][0])).toContain('/origins/local_ws-1/pull-requests/7');
        expect(String(fetchMock.mock.calls[2][0])).toContain('workspaceId=ws-1');
        expect(String(fetchMock.mock.calls[2][0])).toContain('repoId=repo-1');
        expect(String(fetchMock.mock.calls[3][0])).toContain('/origins/local_ws-1/pull-requests/recent-opened');
        expect(fetchMock.mock.calls[3][1]?.method).toBe('POST');
        expect(JSON.parse(fetchMock.mock.calls[3][1]?.body as string)).toMatchObject({
            workspaceId: 'ws-1',
            repoId: 'repo-1',
            number: 7,
            title: 'Validated PR',
            webUrl: 'https://github.com/acme/web/pull/7?notification=1',
        });
        await waitFor(() =>
            expect(window.location.hash).toContain('/panel/pull-requests/ws-1/7/overview'),
        );
        expect(window.location.hash).toContain('#repos/repo-1/panel/pull-requests/ws-1/7/overview');
        await waitFor(() => expect(screen.getByText('Validated PR')).toBeInTheDocument());
    });

    it('opens a PR by bare number when the Open button is clicked', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }))
            .mockResolvedValueOnce(jsonResponse({ id: 12, number: 12, title: 'Button PR' }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 12, title: 'Button PR' })],
            }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        fireEvent.change(screen.getByTestId('open-pr-input'), { target: { value: '12' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('open-pr-button'));
        });

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
        expect(String(fetchMock.mock.calls[2][0])).toContain('/origins/local_ws-1/pull-requests/12');
        expect(String(fetchMock.mock.calls[2][0])).toContain('workspaceId=ws-1');
        expect(String(fetchMock.mock.calls[2][0])).toContain('repoId=repo-1');
        expect(window.location.hash).toContain('panel/pull-requests/ws-1/12/overview');
    });

    it('opens a PR from a full GitHub URL matched to another registered workspace', async () => {
        mockWorkspaces = [
            { id: 'ws-1', remoteUrl: 'https://github.com/acme/web.git' },
            { id: 'ws-2', remoteUrl: 'git@github.com:acme/api.git' },
        ];
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }))
            .mockResolvedValueOnce(jsonResponse({ id: 99, number: 99, title: 'API workspace PR' }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ workspaceId: 'ws-2', repoId: 'ws-2', number: 99, title: 'API workspace PR' })],
            }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        fireEvent.change(screen.getByTestId('open-pr-input'), {
            target: { value: 'https://github.com/acme/api/pull/99' },
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('open-pr-button'));
        });

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
        expect(String(fetchMock.mock.calls[2][0])).toContain('/origins/gh_acme_api/pull-requests/99');
        expect(String(fetchMock.mock.calls[2][0])).toContain('workspaceId=ws-2');
        expect(String(fetchMock.mock.calls[2][0])).toContain('repoId=ws-2');
        expect(String(fetchMock.mock.calls[3][0])).toContain('/origins/gh_acme_api/pull-requests/recent-opened');
        expect(JSON.parse(fetchMock.mock.calls[3][1]?.body as string)).toMatchObject({
            workspaceId: 'ws-2',
            repoId: 'ws-2',
            number: 99,
            title: 'API workspace PR',
        });
        await waitFor(() =>
            expect(window.location.hash).toContain('#repos/repo-1/panel/pull-requests/ws-2/99/overview'),
        );
    });

    it('opens closed/merged or non-listed PRs (validation succeeds even if missing from list)', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }))
            .mockResolvedValueOnce(jsonResponse({ id: 50, number: 50, status: 'merged', title: 'Merged PR' }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 50, title: 'Merged PR' })],
            }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        fireEvent.change(screen.getByTestId('open-pr-input'), { target: { value: '50' } });
        await act(async () => { fireEvent.click(screen.getByTestId('open-pr-button')); });

        await waitFor(() => expect(window.location.hash).toContain('panel/pull-requests/ws-1/50/overview'));
        expect(screen.queryByTestId('open-pr-error')).not.toBeInTheDocument();
    });

    it('shows an inline error and does not navigate when validation returns 404', async () => {
        const originalHash = window.location.hash;
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }))
            .mockResolvedValueOnce(jsonResponse({ error: 'not found' }, { ok: false, status: 404 }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        fireEvent.change(screen.getByTestId('open-pr-input'), { target: { value: '404' } });
        await act(async () => { fireEvent.click(screen.getByTestId('open-pr-button')); });

        await waitFor(() => expect(screen.getByTestId('open-pr-error')).toBeInTheDocument());
        expect(screen.getByTestId('open-pr-error').textContent).toMatch(/404/);
        expect(mockDispatch).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: 'SET_SELECTED_PR' }),
        );
        expect(window.location.hash).toBe(originalHash);
        expect(fetchMock.mock.calls.some(call =>
            String(call[0]).includes('/recent-opened') && call[1]?.method === 'POST',
        )).toBe(false);
    });

    it('removes a stale recent entry after a confirmed 404 on click', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 77, title: 'Stale recent PR' })],
            }))
            .mockResolvedValueOnce(jsonResponse({ error: 'not found' }, { ok: false, status: 404 }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByText('Stale recent PR')).toBeInTheDocument());

        await act(async () => {
            fireEvent.click(screen.getByTestId('recent-opened-pr-entry'));
        });

        await waitFor(() => expect(screen.getByTestId('open-pr-error')).toHaveTextContent('Pull request #77 not found.'));
        await waitFor(() => expect(screen.queryByTestId('recent-opened-prs')).not.toBeInTheDocument());
        expect(String(fetchMock.mock.calls[3][0])).toContain('/origins/local_ws-1/pull-requests/recent-opened/77');
        expect(String(fetchMock.mock.calls[3][0])).toContain('workspaceId=ws-1');
        expect(String(fetchMock.mock.calls[3][0])).toContain('repoId=repo-1');
        expect(fetchMock.mock.calls[3][1]?.method).toBe('DELETE');
    });

    it('removes a recent entry when its remove button is clicked', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 63, title: 'Manually removed PR' })],
            }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByText('Manually removed PR')).toBeInTheDocument());

        await act(async () => {
            fireEvent.click(screen.getByTestId('recent-opened-pr-remove'));
        });

        await waitFor(() => expect(screen.queryByTestId('recent-opened-prs')).not.toBeInTheDocument());
        expect(String(fetchMock.mock.calls[2][0])).toContain('/origins/local_ws-1/pull-requests/recent-opened/63');
        expect(String(fetchMock.mock.calls[2][0])).toContain('workspaceId=ws-1');
        expect(String(fetchMock.mock.calls[2][0])).toContain('repoId=repo-1');
        expect(fetchMock.mock.calls[2][1]?.method).toBe('DELETE');
        // Removing must not attempt to open/validate the PR.
        expect(fetchMock.mock.calls.some(call =>
            /\/pull-requests\/63(\?|$)/.test(String(call[0])),
        )).toBe(false);
    });

    it('surfaces an error and keeps the entry when manual removal fails', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 64, title: 'Undeletable PR' })],
            }))
            .mockResolvedValueOnce(jsonResponse({ error: 'server error' }, { ok: false, status: 500 }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByText('Undeletable PR')).toBeInTheDocument());

        await act(async () => {
            fireEvent.click(screen.getByTestId('recent-opened-pr-remove'));
        });

        await waitFor(() => expect(screen.getByTestId('open-pr-error')).toBeInTheDocument());
        expect(screen.getByText('Undeletable PR')).toBeInTheDocument();
        expect(fetchMock.mock.calls[2][1]?.method).toBe('DELETE');
    });

    it('keeps a recent entry when click validation fails without a confirmed 404', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({
                entries: [makeRecentEntry({ number: 88, title: 'Temporarily unavailable PR' })],
            }))
            .mockResolvedValueOnce(jsonResponse({ error: 'provider failed' }, { ok: false, status: 500 }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        await waitFor(() => expect(screen.getByText('Temporarily unavailable PR')).toBeInTheDocument());

        await act(async () => {
            fireEvent.click(screen.getByTestId('recent-opened-pr-entry'));
        });

        await waitFor(() => expect(screen.getByTestId('open-pr-error')).toBeInTheDocument());
        expect(screen.getByTestId('recent-opened-prs')).toBeInTheDocument();
        expect(fetchMock.mock.calls.some(call =>
            String(call[0]).includes('/recent-opened/') && call[1]?.method === 'DELETE',
        )).toBe(false);
    });

    it('shows an inline error for invalid input and does not call the API', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        fireEvent.change(screen.getByTestId('open-pr-input'), { target: { value: 'not a pr' } });
        await act(async () => { fireEvent.click(screen.getByTestId('open-pr-button')); });

        await waitFor(() => expect(screen.getByTestId('open-pr-error')).toBeInTheDocument());
        expect(fetchMock).toHaveBeenCalledTimes(2); // initial list + recent-opened fetches only
        expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/pull-requests/not'))).toBe(false);
    });

    it('shows a "repository not registered" error for a URL with no matching workspace and does not call PR API', async () => {
        mockWorkspaces = [{ id: 'ws-1', remoteUrl: 'https://github.com/acme/web.git' }];
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        fireEvent.change(screen.getByTestId('open-pr-input'), {
            target: { value: 'https://github.com/unknown/repo/pull/1' },
        });
        await act(async () => { fireEvent.click(screen.getByTestId('open-pr-button')); });

        await waitFor(() => expect(screen.getByTestId('open-pr-error')).toBeInTheDocument());
        expect(screen.getByTestId('open-pr-error').textContent).toMatch(/not registered/i);
        // No PR validation request was made.
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not record a recent entry when validation fails with an auth/provider error', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }))
            .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, { ok: false, status: 401 }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        fireEvent.change(screen.getByTestId('open-pr-input'), { target: { value: '123' } });
        await act(async () => { fireEvent.click(screen.getByTestId('open-pr-button')); });

        await waitFor(() => expect(screen.getByTestId('open-pr-error')).toBeInTheDocument());
        expect(fetchMock.mock.calls.some(call =>
            String(call[0]).includes('/recent-opened') && call[1]?.method === 'POST',
        )).toBe(false);
    });

    it('clears the error when the user edits the input again', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ pullRequests: [] }))
            .mockResolvedValueOnce(jsonResponse({ entries: [] }));
        global.fetch = fetchMock;

        await act(async () => { await renderTab(); });
        fireEvent.change(screen.getByTestId('open-pr-input'), { target: { value: 'bad' } });
        await act(async () => { fireEvent.click(screen.getByTestId('open-pr-button')); });
        await waitFor(() => expect(screen.getByTestId('open-pr-error')).toBeInTheDocument());

        fireEvent.change(screen.getByTestId('open-pr-input'), { target: { value: 'bad2' } });
        expect(screen.queryByTestId('open-pr-error')).not.toBeInTheDocument();
    });
});

describe('selection attachment ownership', () => {
    it('forwards the explicit owner to the selected PR detail and replaces it on rerender', async () => {
        mockSelectedPrId = 7;
        mockFetchOk([]);
        const view = await renderTab({ attachmentDestinationId: 'ws-1' });
        await waitFor(() => expect(screen.getByTestId('pr-detail-owner')).toBeInTheDocument());
        const { PullRequestsTab } = await import('../../../../src/react/features/pull-requests/PullRequestsTab');
        for (const destination of ['ws-1', 'remote:one:ws-1', 'remote:two:ws-1']) {
            view.rerender(<PullRequestsTab repoId="repo-1" workspaceId="ws-1" attachmentDestinationId={destination} />);
            expect(screen.getByTestId('pr-detail-owner')).toHaveAttribute('data-destination', destination);
            expect(screen.getByTestId('pr-detail-owner')).toHaveAttribute('data-workspace', 'ws-1');
        }
    });
});


describe('panel owner PR URL lookup', () => {
    it('opens a remote owner URL without borrowing a matching local workspace', async () => {
        const { CocClient } = await import('@plusplusoneplusplus/coc-client');
        const remoteUrl = 'https://github.com/acme/remote.git';
        mockWorkspaces = [{ id: 'local-other', remoteUrl }];
        mockFetchOk([]);
        const owner = { workspaceId: 'ws-1', selectionId: 'remote:owner:ws-1', baseUrl: 'https://owner.test',
            client: new CocClient({ baseUrl: 'https://owner.test' }) };
        await renderTab({ remoteUrl, attachmentDestinationId: owner.selectionId }, owner);
        await waitFor(() => expect(screen.getByTestId('open-pr-input')).toBeInTheDocument());
        fireEvent.change(screen.getByTestId('open-pr-input'), { target: { value: 'https://github.com/acme/remote/pull/17' } });
        fireEvent.click(screen.getByTestId('open-pr-button'));
        await waitFor(() => expect(location.hash).toContain('/panel/pull-requests/remote%3Aowner%3Aws-1/17/overview'));
        const urls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[0]));
        expect(urls.every(url => url.startsWith('https://owner.test/'))).toBe(true);
        expect(urls.some(url => url.includes('local-other'))).toBe(false);
    });
});
