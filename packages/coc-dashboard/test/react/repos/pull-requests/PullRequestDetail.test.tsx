import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { mockViewport } from '../../../helpers/viewport-mock';
import { getReviewChatPlacementStorageKey } from '../../../../src/react/features/git/commits/commitChatPlacement';
import { extractFileDiffFromCombined } from '../../../../src/react/features/git/diff/diffSource';

// Threads, commits and checks go over PullRequestService: answer them on the test's fetch.
vi.unmock('../../../../src/react/api/pullRequests');

const panelOwner = vi.hoisted(() => ({ destination: undefined as string | undefined, workspace: undefined as string | undefined }));

const reviewTesting = vi.hoisted(() => ({ on: false }));
vi.mock('../../../../src/react/features/pull-requests/PrReviewButton', () => ({
    PrReviewButton: ({ baseSha, headSha, onStarted }: any) => (
        <button data-testid="pr-review-button" onClick={onStarted}>{`${baseSha}...${headSha}`}</button>
    ),
}));

vi.mock('../../../../src/react/utils/config', () => ({
    isReviewTestingEnabled: () => reviewTesting.on,
    isVoiceDictationEnabled: () => false,
    DASHBOARD_CONFIG_UPDATED_EVENT: 'coc-dashboard-config-updated',
    getApiBase: () => '',
    getWsPath: () => '/ws',
    isRalphEnabled: () => false,
    getActiveProvider: () => 'copilot',
    getDefaultProvider: () => 'copilot',
    getConfiguredDefaultProvider: () => 'copilot',
    isAutoAgentProviderRoutingEnabled: () => false,
    isCronEnabled: () => false,
    isEffortLevelsEnabled: () => false,
    getDefaultChatStyle: () => 'default',
    isSessionContextAttachmentsEnabled: () => false,
}));

const prefsMocks = vi.hoisted(() => ({
    getWorkspacePreferences: vi.fn().mockResolvedValue({}),
    patchWorkspacePreferences: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../src/react/hooks/preferences/preferencesApi', () => ({
    getWorkspacePreferences: prefsMocks.getWorkspacePreferences,
    patchWorkspacePreferences: prefsMocks.patchWorkspacePreferences,
}));

const mockDispatch = vi.fn();
vi.mock('../../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({ state: {}, dispatch: mockDispatch }),
}));

// Stub marked so tests don't need a full DOM
vi.mock('marked', () => ({
    Marked: class {
        parse(md: string) { return `<p>${md}</p>`; }
        // Production code chains `.use(extension)` (e.g. the shared math
        // extension on the PR review summary renderer); the stub must return a
        // chainable instance so module-load-time construction doesn't throw.
        use() { return this; }
    },
    marked: Object.assign(
        (md: string) => `<p>${md}</p>`,
        {
            parse: (md: string) => `<p>${md}</p>`,
            setOptions: () => {},
            use: () => {},
        },
    ),
}));

const makePr = (overrides: Partial<any> = {}) => ({
    id: 142,
    number: 142,
    title: 'Add retry logic for transient failures',
    description: 'Fix flaky network calls.',
    sourceBranch: 'feature/retry-logic',
    targetBranch: 'main',
    status: 'open',
    createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    url: 'https://example.com/pr/142',
    createdBy: { displayName: 'Alice' },
    reviewers: [],
    labels: [],
    ...overrides,
});

const makeThreads = (overrides: Partial<any>[] = []) =>
    overrides.map((o, i) => ({
        id: i + 1,
        comments: [{ id: 1, author: { displayName: 'Bob' }, body: 'LGTM', createdAt: new Date().toISOString() }],
        ...o,
    }));

const makeCommits = (overrides: Partial<any>[] = [{}]) =>
    overrides.map((o, i) => ({
        sha: `abcdef${i}1234567890`,
        shortSha: `abcdef${i}`,
        title: i === 0 ? 'Add retry logic' : `Commit ${i + 1}`,
        message: i === 0 ? 'Add retry logic\n\nDetailed body' : `Commit ${i + 1}`,
        author: { displayName: 'Alice', email: 'alice@example.com' },
        authoredAt: '2024-01-01T00:00:00Z',
        committedAt: '2024-01-01T01:00:00Z',
        url: 'https://example.com/commit/abcdef',
        ...o,
    }));

/** JSON response shape that satisfies both the SPA's CocApiClient and the
 *  fallback `await response.json()` path. */
function jsonResponse(payload: unknown, ok = true, status = 200) {
    return {
        ok,
        status,
        headers: { get: () => 'application/json' },
        json: () => Promise.resolve(payload),
        text: () => Promise.resolve(JSON.stringify(payload)),
    } as unknown as Response;
}

/** File rows of the shared changed-files navigator. */
function fileRows() {
    return Array.from(screen.getByRole('complementary', { name: 'Changed files' }).querySelectorAll<HTMLElement>('[data-file-path]'));
}

/** text/plain response used by the diff endpoint. */
function textResponse(body: string) {
    return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/plain' },
        text: () => Promise.resolve(body),
    } as unknown as Response;
}

/**
 * Catch-all for the requests the inline FileDiffPanel makes after the initial
 * detail quintet: the per-file diff, comments, and review progress. The
 * per-file diff is sliced out of the same combined diff the server caches, so
 * the inline panel shows exactly one file's hunks.
 */
function detailFallbackResponse(diffText: string, url: string): Response {
    if (url.includes('/diff/files/')) {
        const path = decodeURIComponent(url.split('/diff/files/')[1].split('?')[0]);
        return jsonResponse({ diff: extractFileDiffFromCombined(diffText, path) ?? '' });
    }
    if (url.includes('/review-progress')) return jsonResponse({ progress: null });
    return jsonResponse({ comments: [] });
}

/** A Connect JSON answer (or error) from PullRequestService. */
function rpcResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const CHECK_STATES: Record<string, string> = {
    pending: 'CHECK_STATE_PENDING', running: 'CHECK_STATE_RUNNING', success: 'CHECK_STATE_SUCCESS', failure: 'CHECK_STATE_FAILURE',
    cancelled: 'CHECK_STATE_CANCELLED', skipped: 'CHECK_STATE_SKIPPED', warning: 'CHECK_STATE_WARNING',
};

/** REST-shaped fixtures as PullRequestService proto JSON. */
const rpcPerson = (p: any) => (p ? { id: String(p.id ?? ''), name: p.displayName ?? '', login: p.login ?? '' } : undefined);
const rpcThread = (t: any) => ({
    id: String(t.id), status: t.status ?? '', resolved: t.status === 'resolved' || t.status === 'closed',
    path: t.threadContext?.filePath ?? '', startLine: t.threadContext?.startLine ?? t.threadContext?.line ?? 0,
    endLine: t.threadContext?.endLine ?? t.threadContext?.line ?? 0, onOldSide: t.threadContext?.side === 'left',
    comments: (t.comments ?? []).map((c: any) => ({ id: String(c.id), author: rpcPerson(c.author), body: c.body, ...(c.createdAt ? { createdAt: c.createdAt } : {}) })),
});
const rpcCommit = (c: any) => ({ sha: c.id, shortSha: c.shortId, subject: c.subject, message: c.message, author: rpcPerson(c.author), authoredAt: c.authoredAt });
const rpcCheck = (c: any) => ({
    id: c.id, name: c.name, state: CHECK_STATES[c.status] ?? 'CHECK_STATE_UNSPECIFIED', source: c.source,
    description: c.description ?? '', url: c.detailsUrl ?? '',
    ...(c.durationMs !== undefined ? { startedAt: new Date(Date.UTC(2024, 0, 1)).toISOString(), completedAt: new Date(Date.UTC(2024, 0, 1) + c.durationMs).toISOString() } : {}),
});
const RPC_VOTES: Record<string, string> = {
    approved: 'REVIEW_VOTE_APPROVED', 'approved-with-suggestions': 'REVIEW_VOTE_APPROVED_WITH_SUGGESTIONS',
    'waiting-for-author': 'REVIEW_VOTE_WAITING_FOR_AUTHOR', rejected: 'REVIEW_VOTE_REJECTED',
};
const RPC_STATES: Record<string, string> = {
    open: 'PULL_REQUEST_STATE_OPEN', draft: 'PULL_REQUEST_STATE_DRAFT', merged: 'PULL_REQUEST_STATE_MERGED', closed: 'PULL_REQUEST_STATE_CLOSED',
};
const rpcPullRequest = (p: any) => ({
    number: p.number, providerId: String(p.id ?? p.number), title: p.title ?? '', description: p.description ?? '',
    url: p.url ?? '', state: p.isDraft ? 'PULL_REQUEST_STATE_DRAFT' : RPC_STATES[p.status] ?? 'PULL_REQUEST_STATE_OPEN',
    author: rpcPerson(p.author ?? p.createdBy), sourceBranch: p.sourceBranch ?? '', targetBranch: p.targetBranch ?? '',
    ...(p.createdAt ? { createdAt: p.createdAt } : {}), ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
    labels: p.labels ?? [], repoId: 'repo-1',
    reviewers: (p.reviewers ?? []).map((r: any) => ({ person: rpcPerson(r.identity), vote: RPC_VOTES[r.vote] ?? 'REVIEW_VOTE_NONE', required: !!r.isRequired })),
    ...(p.headSha ? { headSha: p.headSha } : {}), ...(p.baseSha ? { baseSha: p.baseSha } : {}),
    ...(p.diffStats ? { diffStats: p.diffStats } : {}),
    ...(p.mergeability?.state ? { mergeability: `MERGEABILITY_${String(p.mergeability.state).toUpperCase()}` } : {}),
    ...(p.autoMerge?.enabled ? { autoMerge: { state: `AUTO_MERGE_STATE_${String(p.autoMerge.state ?? 'armed').toUpperCase()}`, mergeMethod: p.autoMerge.mergeMethod ?? '', blockedReason: p.autoMerge.blockedReason ?? '' } } : {}),
});
const RPC_CODES: Record<number, string> = { 400: 'invalid_argument', 401: 'unauthenticated', 404: 'not_found', 429: 'resource_exhausted', 500: 'internal' };

interface DetailFetch {
    pr?: any;
    prError?: { status: number; message: string };
    threads?: any[] | 'error';
    diffText?: string;
    commits?: any[] | 'error';
    checks?: any[] | 'error';
    /** Answer to MergePullRequest: the server's refusal, or the merged state. */
    merge?: { refusal: string } | { state: string };
}

/** Answers the PR detail reads by URL: the REST detail and diff, and the PullRequestService RPCs. */
function mockDetailFetch({ pr, prError, threads = [], diffText = '', commits = [], checks = [], merge = { state: 'PULL_REQUEST_STATE_MERGED' } }: DetailFetch) {
    const failed = () => rpcResponse({ code: 'internal', message: 'boom' }, 500);
    global.fetch = vi.fn().mockImplementation(function (input: any) {
        const url = String(input);
        const rpcMethod = url.includes('/rpc/coc.v1.PullRequestService') ? url.split('/').pop() : undefined;
        if (rpcMethod === 'ListReviewThreads') return Promise.resolve(threads === 'error' ? failed() : rpcResponse({ threads: threads.map(rpcThread) }));
        if (rpcMethod === 'ListPullRequestCommits') return Promise.resolve(commits === 'error' ? failed() : rpcResponse({ commits: commits.map(rpcCommit) }));
        if (rpcMethod === 'ListPullRequestChecks') return Promise.resolve(checks === 'error' ? failed() : rpcResponse({ checks: checks.map(rpcCheck) }));
        if (rpcMethod === 'GetPullRequest') {
            return Promise.resolve(prError
                ? rpcResponse({ code: RPC_CODES[prError.status] ?? 'internal', message: prError.message }, prError.status)
                : rpcResponse({ pullRequest: rpcPullRequest(pr) }));
        }
        if (rpcMethod === 'GetPullRequestDiff') {
            const req = JSON.parse(new TextDecoder().decode(arguments[1]?.body as Uint8Array));
            // No file sides here: the inline panel stays on the classic patch viewer.
            if (req.sides) return Promise.resolve(rpcResponse({ code: 'unavailable', message: 'no local clone' }, 503));
            return Promise.resolve(rpcResponse({ diff: req.path ? extractFileDiffFromCombined(diffText, req.path) ?? '' : diffText }));
        }
        if (rpcMethod === 'MergePullRequest') {
            return Promise.resolve('refusal' in merge ? rpcResponse({ code: 'failed_precondition', message: merge.refusal }, 400) : rpcResponse(merge));
        }
        if (rpcMethod) return Promise.resolve(rpcResponse({}));
        return Promise.resolve(detailFallbackResponse(diffText, url));
    });
}

/** Mock the full PR detail reads (pr, threads, diff, commits, checks). */
function mockFetchDetail(
    pr: any,
    threads: any[] = [],
    diffText = '',
    commits: any[] = [],
    checks: any[] = [],
) {
    mockDetailFetch({ pr, threads, diffText, commits, checks });
}

function mockFetchPrError(status = 500, message = 'Server error') {
    mockDetailFetch({ prError: { status, message } });
}

const SAMPLE_DIFF = [
    'diff --git a/src/foo.ts b/src/foo.ts',
    '--- a/src/foo.ts',
    '+++ b/src/foo.ts',
    '@@ -1,1 +1,3 @@',
    ' keep',
    '+added one',
    '+added two',
    'diff --git a/src/bar.ts b/src/bar.ts',
    '--- a/src/bar.ts',
    '+++ b/src/bar.ts',
    '@@ -1,2 +1,1 @@',
    ' keep',
    '-removed one',
    '',
].join('\n');

async function renderDetail(props: Partial<any> = {}) {
    vi.doMock('../../../../src/react/features/git/diff/FileDiffPanel', async importOriginal => {
        const actual = await importOriginal<typeof import('../../../../src/react/features/git/diff/FileDiffPanel')>();
        return { ...actual, FileDiffPanel: (props: any) => {
            panelOwner.destination = props.attachmentDestinationId;
            panelOwner.workspace = props.workspaceId;
            return <actual.FileDiffPanel {...props} />;
        } };
    });

    const { PullRequestDetail } = await import(
        '../../../../src/react/features/pull-requests/PullRequestDetail'
    );
    // Imported dynamically alongside the component: `vi.resetModules()` gives
    // every test a fresh module graph, so a statically imported provider would
    // create a *different* React context object than the one the component
    // tree consumes.
    const { QueueProvider } = await import(
        '../../../../src/react/contexts/QueueContext'
    );
    const onBack = props.onBack ?? vi.fn();
    return render(
        <QueueProvider>
            <PullRequestDetail
                repoId="repo-1"
                workspaceId="repo-1"
                remoteUrl="https://github.com/octo/repo.git"
                prId={142}
                onBack={onBack}
                {...props}
            />
        </QueueProvider>
    );
}

beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    reviewTesting.on = false;
    prefsMocks.getWorkspacePreferences.mockResolvedValue({});
    prefsMocks.patchWorkspacePreferences.mockResolvedValue(undefined);
    mockDispatch.mockReset();
    localStorage.clear();
    Object.defineProperty(window, 'location', {
        writable: true,
        value: { hash: '' },
    });
    // The Files tab's inline diff scrolls to its first hunk 50ms after load; jsdom lacks scrollTo.
    if (!HTMLElement.prototype.scrollTo) {
        Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
            configurable: true, writable: true, value: () => {},
        });
    }
});


// ── Successful render ──────────────────────────────────────────────────────────

describe('successful render', () => {
    it('loads provider-backed PR resources through origin APIs with selected workspace metadata', async () => {
        mockFetchDetail(makePr());

        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-title')).toBeInTheDocument());

        const rpcCalls = vi.mocked(global.fetch).mock.calls
            .filter(([input]) => String(input).includes('/rpc/coc.v1.PullRequestService/'))
            .map(([input, init]) => [String(input).split('/').pop(), JSON.parse(new TextDecoder().decode((init as RequestInit).body as Uint8Array))]);
        expect(rpcCalls).toEqual(expect.arrayContaining([
            ['ListReviewThreads', { repoId: 'repo-1', number: 142 }],
            ['ListPullRequestCommits', { repoId: 'repo-1', number: 142 }],
            ['ListPullRequestChecks', { repoId: 'repo-1', number: 142 }],
            ['GetPullRequest', { repoId: 'repo-1', number: 142 }],
            ['GetPullRequestDiff', { repoId: 'repo-1', number: 142 }],
        ]));
        expect(rpcCalls.filter(([m]) => m !== 'GetReviewProgress' && m !== 'ListPullRequestChats' && m !== 'ListRecentPullRequests' && m !== 'UpdateRecentPullRequests')).toHaveLength(5);
    });

    it('renders branch info', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-branches')).toBeInTheDocument());
        const branches = screen.getByTestId('pr-branches').textContent ?? '';
        expect(branches).toContain('main');
        expect(branches).toContain('feature/retry-logic');
    });

    it('renders the description inside the merged review-summary card', async () => {
        mockFetchDetail(makePr({ description: 'Fix flaky network calls.' }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-review-summary')).toBeInTheDocument());
        expect(screen.getByTestId('pr-review-summary-copy').textContent).toContain('Fix flaky network calls.');
    });

    it('shows the fallback copy without a duplicate Open-in-browser link in the summary', async () => {
        mockFetchDetail(makePr({ description: undefined, url: 'https://example.com/pr/142' }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-review-summary')).toBeInTheDocument());
        expect(screen.getByTestId('pr-review-summary-copy').textContent).toContain('No PR description provided.');
        expect(screen.queryByRole('link', { name: 'Open in browser' })).not.toBeInTheDocument();
    });

    it('hides Co-authored-by trailers from the summary body', async () => {
        mockFetchDetail(makePr({ description: 'Fix flaky calls.\n\nCo-authored-by: Bot <bot@example.com>' }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-review-summary')).toBeInTheDocument());
        const copy = screen.getByTestId('pr-review-summary-copy').textContent ?? '';
        expect(copy).toContain('Fix flaky calls.');
        expect(copy).not.toContain('Co-authored-by');
    });

    it('renders reviewer list with correct vote icons', async () => {
        const pr = makePr({
            reviewers: [
                { identity: { displayName: 'Bob' }, vote: 'approved' },
                { identity: { displayName: 'Carol' }, vote: 'rejected' },
            ],
        });
        mockFetchDetail(pr);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getAllByTestId('reviewer-badge')).toHaveLength(2));
        const badges = screen.getAllByTestId('reviewer-badge').map(el => el.textContent ?? '');
        expect(badges[0]).toContain('Approved');
        expect(badges[1]).toContain('Rejected');
    });

    it('renders label chips', async () => {
        mockFetchDetail(makePr({ labels: ['bug', 'high-priority'] }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getAllByTestId('label-chip')).toHaveLength(2));
    });

    it('renders the external link inside the more-actions menu', async () => {
        mockFetchDetail(makePr({ url: 'https://example.com/pr/1' }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-more-actions')).toBeInTheDocument());
        expect(screen.queryByTestId('header-external-link')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('pr-more-actions'));
        expect(screen.getByTestId('header-external-link')).toHaveAttribute('href', 'https://example.com/pr/1');
        expect(screen.getByTestId('header-external-link')).toHaveAttribute('target', '_blank');
        expect(screen.getByTestId('header-external-link').textContent).toBe('Open in browser');
    });

    it('omits the external link from the menu when the PR has no url', async () => {
        mockFetchDetail(makePr({ url: undefined }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-more-actions')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('pr-more-actions'));
        expect(screen.getByTestId('pr-more-menu')).toBeInTheDocument();
        expect(screen.queryByTestId('header-external-link')).not.toBeInTheDocument();
    });
});

// ── Hero / AI badges ───────────────────────────────────────────────────────────

describe('hero metadata', () => {
    it('hides the risk line for low or unknown risk', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-title')).toBeInTheDocument());
        expect(screen.queryByTestId('pr-risk-pill')).not.toBeInTheDocument();
    });

    it('shows medium or high risk as plain text on the status line', async () => {
        mockFetchDetail(makePr({ diffStats: { additions: 5000, deletions: 3000, changedFiles: 80 } }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-risk-pill')).toBeInTheDocument());
        expect(screen.getByTestId('pr-risk-pill').textContent).toMatch(/^(Medium|High) risk$/);
    });

    it('shows auto-merge state as text without emoji', async () => {
        mockFetchDetail(makePr({ autoMerge: { enabled: true, state: 'blocked' } }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-auto-merge-badge')).toBeInTheDocument());
        expect(screen.getByTestId('pr-auto-merge-badge').textContent).toBe('Auto-merge blocked');
    });

    it('renders the additions/deletions delta without a duplicate file count', async () => {
        mockFetchDetail(makePr(), [], SAMPLE_DIFF);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-delta')).toBeInTheDocument());
        // SAMPLE_DIFF: +2 additions, -1 deletion across 2 files.
        expect(screen.getByTestId('pr-delta').textContent).toBe('+2 −1');
        expect(screen.queryByTestId('pr-file-count')).not.toBeInTheDocument();
    });

    it('hides the delta metadata when the diff is empty', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-title')).toBeInTheDocument());
        expect(screen.queryByTestId('pr-delta')).not.toBeInTheDocument();
    });

    it('shows one primary action and moves secondary actions into the more-actions menu', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-open-ai-assistant')).toBeInTheDocument());
        // Dead buttons are gone.
        expect(screen.queryByTestId('pr-merge-when-ready')).not.toBeInTheDocument();
        expect(screen.queryByTestId('pr-request-changes')).not.toBeInTheDocument();
        // Secondary actions stay hidden until the menu opens.
        for (const id of ['pr-copy-summary', 'pr-refresh']) {
            expect(screen.queryByTestId(id)).not.toBeInTheDocument();
        }
        fireEvent.click(screen.getByTestId('pr-more-actions'));
        for (const id of ['pr-copy-summary', 'pr-refresh']) {
            expect(screen.getByTestId(id)).toBeInTheDocument();
        }
        // Outside click closes the menu.
        fireEvent.mouseDown(document.body);
        expect(screen.queryByTestId('pr-more-menu')).not.toBeInTheDocument();
    });

    it('has a Review button only when AI review is on', async () => {
        mockFetchDetail(makePr({ baseSha: 'aaa', headSha: 'bbb' }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-open-ai-assistant')).toBeInTheDocument());
        expect(screen.queryByTestId('pr-review-button')).not.toBeInTheDocument();
    });

    it('shows a started review in the chat of the pull request, also when that chat is open', async () => {
        reviewTesting.on = true;
        mockFetchDetail(makePr({ baseSha: 'aaa', headSha: 'bbb' }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-review-button')).toHaveTextContent('aaa...bbb'));
        const chatReads = () => vi.mocked(global.fetch).mock.calls.filter(([url]) => String(url).endsWith('/ListPullRequestChats')).length;

        await act(async () => { fireEvent.click(screen.getByTestId('pr-review-button')); });
        await waitFor(() => expect(screen.getByTestId('pr-chat-panel')).toBeInTheDocument());
        const before = chatReads();

        await act(async () => { fireEvent.click(screen.getByTestId('pr-review-button')); });
        expect(screen.getByTestId('pr-chat-panel')).toBeInTheDocument();
        await waitFor(() => expect(chatReads()).toBe(before + 1));
    });

    it('hides the grouped-threads sidebar when there are no threads', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('overview-tab')).toBeInTheDocument());
        expect(screen.queryByTestId('pr-ai-thread-groups')).not.toBeInTheDocument();
    });

    it('renders deterministic review-summary facts and copies the PR description', async () => {
        const clipboardWrite = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: clipboardWrite },
        });
        const pr = makePr({
            description: 'Fix flaky network calls with bounded retries.',
            reviewers: [
                { identity: { displayName: 'Bob' }, vote: 'approved' },
                { identity: { displayName: 'Carol' }, vote: 'noVote' },
            ],
        });
        const threads = makeThreads([{
            status: 'active',
            threadContext: { filePath: 'src/retry.ts', line: 44 },
            comments: [{
                id: 'comment-actual',
                body: 'Please handle timeout cancellation before merge.',
            }],
        }]);
        const checks = [{
            id: 'lint',
            name: 'lint',
            status: 'failure',
            source: 'check',
            description: 'eslint failed',
        }];

        mockFetchDetail(pr, threads, SAMPLE_DIFF, [], checks);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-review-summary')).toBeInTheDocument());

        expect(screen.getByTestId('pr-review-summary-copy').textContent?.trim()).toBe('Fix flaky network calls with bounded retries.');
        expect(screen.queryByTestId('pr-review-metrics')).not.toBeInTheDocument();
        const findings = screen.getByTestId('pr-review-findings').textContent ?? '';
        expect(findings).toContain('lint: eslint failed');
        expect(findings).toContain('src/retry.ts:44');
        expect(screen.queryByTestId('pr-quick-workflow')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('pr-more-actions'));
        fireEvent.click(screen.getByTestId('pr-copy-summary'));
        expect(clipboardWrite).toHaveBeenCalledWith('Fix flaky network calls with bounded retries.');
    });
});

// ── Back button ────────────────────────────────────────────────────────────────

describe('back button', () => {
    it('calls the panel back action when back is clicked (mobile)', async () => {
        mockFetchDetail(makePr());
        const onBack = vi.fn();
        await act(async () => { await renderDetail({ onBack, isMobile: true }); });
        await waitFor(() => expect(screen.getByTestId('back-button')).toBeInTheDocument());

        fireEvent.click(screen.getByTestId('back-button'));
        expect(onBack).toHaveBeenCalled();
    });

    it('does not render back button on desktop (isMobile=false)', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail({ isMobile: false }); });
        await waitFor(() => expect(screen.getByTestId('pr-title')).toBeInTheDocument());
        expect(screen.queryByTestId('back-button')).not.toBeInTheDocument();
    });
});

// ── Tabs ───────────────────────────────────────────────────────────────────────

describe('tabs', () => {
    it('uses Overview for an invalid restored panel section', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail({ selectedTab: 'removed-section' }); });
        await waitFor(() => expect(screen.getByTestId('overview-tab')).toBeInTheDocument());
    });

    it('opens reviews with the current concrete owner after mounted owner and PR changes', async () => {
        const { registerCloneBaseUrls, setActiveCloneForRouting } = await import(
            '../../../../src/react/repos/cloneRegistry'
        );
        registerCloneBaseUrls([
            { workspaceId: 'repo-1', cloneKey: 'remote:one:repo-1', baseUrl: 'https://one.example' },
            { workspaceId: 'repo-1', cloneKey: 'remote:two:repo-1', baseUrl: 'https://two.example' },
        ]);
        setActiveCloneForRouting('remote:two:repo-1');
        const open = vi.spyOn(window, 'open').mockReturnValue(null);
        mockFetchDetail(makePr(), [], SAMPLE_DIFF);
        let result: Awaited<ReturnType<typeof renderDetail>>;
        await act(async () => { result = await renderDetail({ attachmentDestinationId: 'remote:one:repo-1' }); });
        await waitFor(() => expect(screen.getByTestId('tab-files')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-files'));
        const { PullRequestDetail } = await import('../../../../src/react/features/pull-requests/PullRequestDetail');
        const { QueueProvider } = await import('../../../../src/react/contexts/QueueContext');
        for (const [owner, baseUrl] of [
            ['remote:one:repo-1', 'https://one.example'],
            ['remote:two:repo-1', 'https://two.example'],
            ['repo-1', null],
        ] as const) {
            result!.rerender(<QueueProvider><PullRequestDetail repoId="repo-1" workspaceId="repo-1"
                remoteUrl="https://github.com/octo/repo.git" prId={142} onBack={mockDispatch}
                attachmentDestinationId={owner} /></QueueProvider>);
            fireEvent.click(screen.getByTestId('pr-diff-popout'));
            const url = new URL(String(open.mock.calls.at(-1)![0]), 'https://dashboard.example');
            expect(url.searchParams.get('workspace')).toBe('repo-1');
            expect(url.searchParams.get('sourceSelectionId')).toBe(owner);
            expect(url.searchParams.get('cloneBaseUrl')).toBe(baseUrl);
            expect(url.searchParams.get('origin')).toBe('gh_octo_repo');
            expect(url.hash).toBe('#popout/git-review/pr/142');
        }
        mockDetailFetch({ pr: makePr({ id: 143, number: 143 }), diffText: SAMPLE_DIFF });
        await act(async () => {
            result!.rerender(<QueueProvider><PullRequestDetail repoId="repo-1" workspaceId="repo-1"
                remoteUrl="https://github.com/octo/repo.git" prId={143} onBack={mockDispatch}
                attachmentDestinationId="remote:one:repo-1" /></QueueProvider>);
        });
        await waitFor(() => expect(screen.getByTestId('pr-diff-popout')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('pr-diff-popout'));
        const url = new URL(String(open.mock.calls.at(-1)![0]), 'https://dashboard.example');
        expect(url.searchParams.get('sourceSelectionId')).toBe('remote:one:repo-1');
        expect(url.hash).toBe('#popout/git-review/pr/143');
        open.mockRestore();
    });

    it.each(['repo-1', 'remote:one:repo-1', 'remote:two:repo-1'])('passes owner %s through the real Files panel', async destination => {
        const { registerCloneBaseUrls } = await import('../../../../src/react/repos/cloneRegistry');
        registerCloneBaseUrls([
            { workspaceId: 'repo-1', cloneKey: 'remote:one:repo-1', baseUrl: 'https://one.example' },
            { workspaceId: 'repo-1', cloneKey: 'remote:two:repo-1', baseUrl: 'https://two.example' },
        ]);
        mockFetchDetail(makePr(), [], SAMPLE_DIFF);
        await act(async () => { await renderDetail({ attachmentDestinationId: destination }); });
        await waitFor(() => expect(screen.getByTestId('tab-files')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-files'));
        await waitFor(() => expect(panelOwner.destination).toBe(destination));
        expect(panelOwner.workspace).toBe('repo-1');
    });

    it('embeds the thread list inside the Overview tab when threads exist', async () => {
        mockFetchDetail(makePr(), makeThreads([{}, {}]));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('overview-tab')).toBeInTheDocument());
        expect(screen.getByTestId('threads-tab')).toBeInTheDocument();
        expect(screen.getByTestId('tab-overview').textContent).toContain('2');
    });

    it('switches to the Files tab and renders rows from the real diff', async () => {
        mockFetchDetail(makePr(), [], SAMPLE_DIFF);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-files')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-files'));
        expect(screen.getByTestId('files-tab')).toBeInTheDocument();
        expect(screen.getByTestId('pr-files-panel')).toBeInTheDocument();
        expect(fileRows()).toHaveLength(2);
        expect(screen.queryByText(/AI annotation/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/AI focus file/i)).not.toBeInTheDocument();
        expect(screen.getByTestId('tab-files').textContent).toContain('2');
    });

    it('opens PR review pop-out URLs with the resolved origin ID from the explicit pop-out action', async () => {
        const openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window);
        mockFetchDetail(makePr(), [], SAMPLE_DIFF);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-files')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-files'));

        // Clicking a file row selects it inline and must NOT open the pop-out window.
        fireEvent.click(fileRows()[0]);
        expect(openSpy).not.toHaveBeenCalled();

        // The pop-out remains reachable via its explicit button.
        fireEvent.click(screen.getByTestId('pr-diff-popout'));
        expect(openSpy).toHaveBeenCalledWith(
            '/?workspace=repo-1&repo=repo-1&origin=gh_octo_repo#popout/git-review/pr/142',
            'coc-git-review-pr-142',
            'width=1200,height=800',
        );
        openSpy.mockRestore();
    });

    it('renders a split layout with the changed-files list and an inline diff panel in the Files tab', async () => {
        mockFetchDetail(makePr(), makeThreads([{
            id: 'thread-actual',
            threadContext: { filePath: '/src/foo.ts', line: 2, side: 'right' },
            comments: [{
                id: 'comment-actual',
                author: { displayName: 'Bob' },
                body: 'This should come from the provider thread.',
                createdAt: new Date('2024-01-03T00:00:00Z').toISOString(),
            }],
        }]), SAMPLE_DIFF);

        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-files')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-files'));

        // Left rail: changed-files list. Right rail: the shared FileDiffPanel —
        // the same component the pop-out review window renders — not the slim
        // mobile-only viewer.
        expect(fileRows().length).toBeGreaterThan(0);
        expect(screen.getByTestId('pr-shared-diff-panel')).toBeInTheDocument();
        expect(screen.queryByTestId('pr-diff-panel')).not.toBeInTheDocument();
        // The first file (src/foo.ts) is selected by default and its diff renders inline.
        await waitFor(() => expect(screen.getByTestId('file-diff-content')).toBeInTheDocument());
        // Pop-out stays reachable from the shared header's actions slot.
        expect(screen.getByTestId('file-diff-header').querySelector('[data-testid="pr-diff-popout"]'))
            .not.toBeNull();
        // Legacy inline-comment / diff-card surfaces are not part of this panel.
        expect(screen.queryByTestId('pr-file-inline-comments')).not.toBeInTheDocument();
        expect(screen.queryByTestId('pr-file-diff-card')).not.toBeInTheDocument();
    });

    it('renders the selected file diff inline and swaps it (and only it) when another file is selected', async () => {
        mockFetchDetail(makePr(), [], SAMPLE_DIFF);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-files')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-files'));

        // Default selection is the first file (src/foo.ts): its added lines show,
        // and the OTHER file's removed line is not rendered (per-file fetch).
        await waitFor(() => {
            const fooDiff = screen.getByTestId('file-diff-content');
            expect(fooDiff.textContent).toContain('added one');
        });
        const fooDiff = screen.getByTestId('file-diff-content');
        expect(fooDiff.textContent).toContain('added two');
        expect(fooDiff.textContent).not.toContain('removed one');

        // Select the second file → the panel swaps to that file's diff only.
        const barRow = fileRows()
            .find(r => r.getAttribute('data-file-path') === 'src/bar.ts');
        expect(barRow).toBeDefined();
        await act(async () => { fireEvent.click(barRow!); });

        await waitFor(() => {
            const barDiff = screen.getByTestId('file-diff-content');
            expect(barDiff.textContent).toContain('removed one');
        });
        expect(screen.getByTestId('file-diff-content').textContent).not.toContain('added one');
    });

    it('switches to the Commits tab and renders real commits from ListPullRequestCommits', async () => {
        const commits = [
            {
                id: 'abc1234deadbeef0000000000000000000000000',
                shortId: 'abc1234',
                message: 'feat: stream JSONL parser',
                subject: 'feat: stream JSONL parser',
                author: { displayName: 'Alice' },
                authoredAt: new Date('2024-01-04T12:34:56Z').toISOString(),
            },
            {
                id: 'def5678deadbeef0000000000000000000000000',
                shortId: 'def5678',
                message: 'fix: handle abort',
                subject: 'fix: handle abort',
                author: { displayName: 'Bob' },
                authoredAt: new Date('2024-01-05T12:34:56Z').toISOString(),
            },
        ];
        mockFetchDetail(makePr(), [], '', commits);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-commits')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-commits'));
        expect(screen.getByTestId('commits-tab')).toBeInTheDocument();
        expect(screen.getByTestId('pr-commit-table')).toBeInTheDocument();
        const rows = screen.getAllByTestId('pr-commit-row');
        expect(rows).toHaveLength(2);
        expect(rows[0].textContent).toContain('feat: stream JSONL parser');
        expect(rows[0].textContent).toContain('abc1234');
        expect(rows[1].textContent).toContain('fix: handle abort');
        expect(rows[1].textContent).toContain('def5678');
        // Commit list is no longer mocked — preview notice must not appear here.
        expect(screen.queryByTestId('pr-tab-preview-notice')).not.toBeInTheDocument();
        expect(screen.getByTestId('tab-commits').textContent).toContain('2');
    });

    it('renders an empty-state message when ListPullRequestCommits returns no commits', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-commits')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-commits'));
        expect(screen.getByTestId('pr-commits-empty')).toBeInTheDocument();
        expect(screen.queryByTestId('pr-commit-table')).not.toBeInTheDocument();
    });

    it('surfaces an error banner when ListPullRequestCommits fails', async () => {
        mockDetailFetch({ pr: makePr(), commits: 'error' });
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-commits')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-commits'));
        expect(screen.getByTestId('pr-commits-error').textContent).toMatch(/Failed to load commits/);
        expect(screen.queryByTestId('pr-commit-table')).not.toBeInTheDocument();
    });

    it('renders an empty-state in the Checks tab when ListPullRequestChecks returns no checks', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-checks')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-checks'));
        expect(screen.getByTestId('checks-tab')).toBeInTheDocument();
        expect(screen.getByTestId('pr-checks-table')).toBeInTheDocument();
        expect(screen.getByTestId('pr-merge-readiness')).toBeInTheDocument();
        expect(screen.getByTestId('pr-checks-empty').textContent).toMatch(/No CI checks reported/i);
        // Preview notice is gone now that checks come from real data.
        expect(screen.queryByTestId('pr-tab-preview-notice')).not.toBeInTheDocument();
    });

    it('renders real check rows + derived merge readiness when ListPullRequestChecks returns data', async () => {
        const checks = [
            {
                id: 'check-1',
                name: 'build',
                status: 'success',
                source: 'check',
                durationMs: 198000,
                detailsUrl: 'https://example.com/runs/1',
            },
            {
                id: 'check-2',
                name: 'lint',
                status: 'failure',
                source: 'check',
                description: 'eslint failed',
                durationMs: 45000,
            },
        ];
        mockFetchDetail(makePr(), [], '', [], checks);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-checks')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-checks'));

        const rows = screen.getAllByTestId('pr-check-row');
        expect(rows).toHaveLength(2);
        expect(rows[0].textContent).toContain('build');
        expect(rows[0].textContent).toContain('Passed');
        expect(rows[1].textContent).toContain('lint');
        expect(rows[1].textContent).toContain('Failed');
        expect(rows[1].textContent).toContain('eslint failed');

        // External link rendered for checks with detailsUrl.
        const checkLink = screen.getAllByTestId('pr-check-link');
        expect(checkLink[0]).toHaveAttribute('href', 'https://example.com/runs/1');

        // Merge readiness reflects the failing check.
        const readiness = screen.getAllByTestId('pr-merge-readiness-item');
        const blocking = readiness.find(el => /1 check failing/i.test(el.textContent ?? ''));
        expect(blocking).toBeDefined();

        // Tab badge shows passing/total.
        expect(screen.getByTestId('tab-checks').textContent).toContain('1/2');
    });

    it('surfaces an error banner when ListPullRequestChecks fails', async () => {
        mockDetailFetch({ pr: makePr(), checks: 'error' });
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-checks')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-checks'));
        expect(screen.getByTestId('pr-checks-error').textContent).toMatch(/Failed to load checks/);
    });
});

// ── AI assistant drawer / lens ─────────────────────────────────────────────────

describe('AI assistant drawer', () => {
    it('opens PR detail chat as a desktop lens and pins back to the drawer position', async () => {
        mockFetchDetail(makePr({ headSha: 'head-sha-142' }));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-open-ai-assistant')).toBeInTheDocument());

        fireEvent.click(screen.getByTestId('pr-open-ai-assistant'));

        await waitFor(() => expect(screen.getByTestId('pr-chat-lens')).toBeInTheDocument());
        expect(screen.getByTestId('pr-chat-lens-header')).toHaveTextContent('PR Chat');
        expect(screen.getByTestId('pr-chat-lens-header')).toHaveTextContent('#142');
        expect(screen.getByTestId('pr-chat-panel')).toBeInTheDocument();
        expect(screen.queryByTestId('pr-ai-assistant')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('pr-chat-pin-btn'));

        const placementKey = getReviewChatPlacementStorageKey({
            type: 'pr',
            workspaceId: 'repo-1',
            repoId: 'repo-1',
            prId: '142',
            headSha: 'head-sha-142',
        });
        expect(localStorage.getItem(placementKey)).toBe('side-panel');
        expect(screen.getByTestId('pr-ai-assistant').getAttribute('aria-hidden')).toBe('false');
        expect(screen.getByTestId('pr-chat-side-panel')).toBeInTheDocument();
        expect(screen.queryByTestId('pr-chat-lens')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('pr-chat-unpin-btn'));

        expect(localStorage.getItem(placementKey)).toBeNull();
        expect(screen.getByTestId('pr-chat-lens')).toBeInTheDocument();
        expect(screen.queryByTestId('pr-ai-assistant')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('pr-chat-frame-close-btn'));
        expect(screen.queryByTestId('pr-chat-lens')).not.toBeInTheDocument();
    });

    it('opens the chat in the drawer on mobile', async () => {
        const restoreViewport = mockViewport(500);
        try {
            localStorage.setItem(getReviewChatPlacementStorageKey({
                type: 'pr',
                workspaceId: 'repo-1',
                repoId: 'repo-1',
                prId: '142',
                headSha: 'head-sha-142',
            }), 'side-panel');
            mockFetchDetail(makePr({ headSha: 'head-sha-142' }));
            await act(async () => { await renderDetail({ isMobile: true }); });
            await waitFor(() => expect(screen.getByTestId('pr-open-ai-assistant')).toBeInTheDocument());

            fireEvent.click(screen.getByTestId('pr-open-ai-assistant'));

            expect(screen.getByTestId('pr-ai-assistant').getAttribute('aria-hidden')).toBe('false');
            expect(screen.queryByTestId('pr-chat-lens')).not.toBeInTheDocument();
            expect(screen.queryByTestId('pr-chat-side-panel')).not.toBeInTheDocument();
            expect(screen.queryByTestId('pr-chat-unpin-btn')).not.toBeInTheDocument();

            fireEvent.click(screen.getByTestId('pr-ai-assistant-close'));
            expect(screen.getByTestId('pr-ai-assistant').getAttribute('aria-hidden')).toBe('true');
        } finally {
            restoreViewport();
        }
    });
});

// ── Error state ────────────────────────────────────────────────────────────────

describe('error state', () => {
    it('renders error message on fetch failure', async () => {
        mockFetchPrError(500, 'Internal server error');
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('error-message')).toBeInTheDocument());
        expect(screen.getByTestId('error-message').textContent).toContain('Internal server error');
    });

    it('keeps the previous PR visible when refresh is rate limited', async () => {
        mockFetchDetail(makePr());
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-title')).toBeInTheDocument());

        mockFetchPrError(429, "GitHub's request limit for this account is used up until 11:43 AM.");
        fireEvent.click(screen.getByTestId('pr-more-actions'));
        fireEvent.click(screen.getByTestId('pr-refresh'));

        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("GitHub's request limit"));
        expect(screen.getByTestId('pr-title')).toHaveTextContent('Add retry logic for transient failures');
    });

    it('keeps the previous checks when their refresh fails', async () => {
        mockFetchDetail(makePr(), [], '', [], [{ id: 'check-1', name: 'build', status: 'success' }]);
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('tab-checks')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('tab-checks'));
        expect(screen.getByTestId('pr-check-row')).toHaveTextContent('build');

        mockDetailFetch({ pr: makePr(), checks: 'error' });
        fireEvent.click(screen.getByTestId('pr-more-actions'));
        fireEvent.click(screen.getByTestId('pr-refresh'));
        await waitFor(() => expect(screen.getByTestId('pr-checks-error')).toBeInTheDocument());
        expect(screen.getByTestId('pr-check-row')).toHaveTextContent('build');
    });

    it('keeps the previous threads and shows their refresh error', async () => {
        mockFetchDetail(makePr(), makeThreads([{}]));
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('threads-tab')).toBeInTheDocument());
        mockDetailFetch({ pr: makePr(), threads: 'error' });
        fireEvent.click(screen.getByTestId('pr-more-actions'));
        fireEvent.click(screen.getByTestId('pr-refresh'));
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('boom'));
        expect(screen.getByTestId('threads-tab')).toBeInTheDocument();
    });
});

// ── Merge ──────────────────────────────────────────────────────────────────────

describe('merge', () => {
    const openMenu = async () => {
        await waitFor(() => expect(screen.getByTestId('pr-more-actions')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('pr-more-actions'));
    };
    const mergeCalls = () => vi.mocked(global.fetch).mock.calls
        .filter(([input]) => String(input).endsWith('.PullRequestService/MergePullRequest'))
        .map(([, init]) => JSON.parse(new TextDecoder().decode((init as RequestInit).body as Uint8Array)));
    const detailCalls = () => vi.mocked(global.fetch).mock.calls.filter(([input]) => String(input).endsWith('/GetPullRequest')).length;

    it('asks first, naming the pull request and squash as the default, then merges with the head sha and refreshes', async () => {
        mockDetailFetch({ pr: makePr({ headSha: 'head123' }) });
        await act(async () => { await renderDetail(); });
        await openMenu();
        expect(screen.getByTestId('pr-merge')).toBeEnabled();
        expect(screen.queryByTestId('pr-merge-disabled-reason')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('pr-merge'));

        expect(mergeCalls()).toEqual([]);
        expect(screen.getByTestId('pr-merge-summary')).toHaveTextContent('#142 Add retry logic for transient failures');
        expect(screen.getByTestId('pr-merge-summary')).toHaveTextContent('Squash and merge');
        expect(screen.getByTestId('pr-merge-method')).toHaveValue('squash');

        fireEvent.change(screen.getByTestId('pr-merge-method'), { target: { value: 'rebase' } });
        expect(screen.getByTestId('pr-merge-summary')).toHaveTextContent('Rebase and merge');
        const before = detailCalls();
        fireEvent.click(screen.getByTestId('pr-merge-confirm'));

        await waitFor(() => expect(mergeCalls()).toEqual([
            { repoId: 'repo-1', number: 142, mergeMethod: 'rebase', expectedHeadSha: 'head123' },
        ]));
        await waitFor(() => expect(screen.queryByTestId('pr-merge-body')).not.toBeInTheDocument());
        await waitFor(() => expect(detailCalls()).toBeGreaterThan(before));
    });

    it('closes the dialog on Cancel without merging', async () => {
        mockDetailFetch({ pr: makePr() });
        await act(async () => { await renderDetail(); });
        await openMenu();
        fireEvent.click(screen.getByTestId('pr-merge'));
        expect(screen.getByTestId('pr-merge-body')).toBeInTheDocument();
        fireEvent.click(screen.getByTestId('pr-merge-cancel'));
        await waitFor(() => expect(screen.queryByTestId('pr-merge-body')).not.toBeInTheDocument());
        expect(mergeCalls()).toEqual([]);
    });

    it('shows the server\'s own reason when the merge is refused and keeps the dialog open', async () => {
        mockDetailFetch({ pr: makePr(), merge: { refusal: 'New commits were pushed since you opened this.' } });
        await act(async () => { await renderDetail(); });
        await openMenu();
        fireEvent.click(screen.getByTestId('pr-merge'));
        fireEvent.click(screen.getByTestId('pr-merge-confirm'));
        await waitFor(() => expect(screen.getByTestId('pr-merge-error')).toHaveTextContent('New commits were pushed since you opened this.'));
        expect(screen.getByTestId('pr-merge-confirm')).toBeEnabled();
    });

    it('says the merge has started when the provider has not finished it', async () => {
        mockDetailFetch({ pr: makePr(), merge: { state: 'PULL_REQUEST_STATE_OPEN' } });
        await act(async () => { await renderDetail(); });
        await openMenu();
        fireEvent.click(screen.getByTestId('pr-merge'));
        fireEvent.click(screen.getByTestId('pr-merge-confirm'));
        await waitFor(() => expect(screen.getByTestId('pr-merge-finishing')).toBeInTheDocument());
        expect(screen.getByTestId('pr-merge-confirm')).toBeDisabled();
    });

    it.each<[string, any, any, string]>([
        ['a draft', { status: 'draft', isDraft: true }, [], 'Still a draft'],
        ['a merged pull request', { status: 'merged' }, [], 'Not open'],
        ['a closed pull request', { status: 'closed' }, [], 'Not open'],
        ['conflicts', { mergeability: { state: 'conflicting' } }, [], 'Has conflicts'],
        ['failing checks', {}, [{ id: 'c1', name: 'build', status: 'failure' }], 'Checks are failing'],
        ['running checks', {}, [{ id: 'c1', name: 'build', status: 'running' }], 'Checks are still running'],
        ['checks that could not be loaded', {}, 'error', 'Checks could not be loaded'],
        ['repository rules', { mergeability: { state: 'blocked' } }, [], "Blocked by the repository's rules"],
    ])('disables Merge with a reason for %s', async (_name, overrides, checks, reason) => {
        mockDetailFetch({ pr: makePr(overrides), checks });
        await act(async () => { await renderDetail(); });
        await waitFor(() => expect(screen.getByTestId('pr-title')).toBeInTheDocument());
        if (checks.length || checks === 'error') await waitFor(() => expect(vi.mocked(global.fetch).mock.calls.some(([i]) => String(i).endsWith('/ListPullRequestChecks'))).toBe(true));
        await openMenu();
        await waitFor(() => expect(screen.getByTestId('pr-merge')).toBeDisabled());
        expect(screen.getByTestId('pr-merge-disabled-reason')).toHaveTextContent(reason);
    });

    it('keeps Merge disabled while a refresh is still loading the checks', async () => {
        mockDetailFetch({ pr: makePr(), checks: [{ id: 'c1', name: 'build', status: 'success' }] });
        await act(async () => { await renderDetail(); });
        await openMenu();
        expect(screen.getByTestId('pr-merge')).toBeEnabled();

        const answer = global.fetch;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        global.fetch = vi.fn().mockImplementation(async (input: any, init: any) => {
            if (String(input).endsWith('/ListPullRequestChecks')) await gate;
            return (answer as any)(input, init);
        });
        fireEvent.click(screen.getByTestId('pr-refresh'));
        fireEvent.click(screen.getByTestId('pr-more-actions'));
        expect(screen.getByTestId('pr-merge')).toBeDisabled();
        expect(screen.getByTestId('pr-merge-disabled-reason')).toHaveTextContent('Loading checks…');

        await act(async () => { release(); });
        await waitFor(() => expect(screen.getByTestId('pr-merge')).toBeEnabled());
        expect(screen.queryByTestId('pr-merge-disabled-reason')).not.toBeInTheDocument();
    });

    it('disables an enabled Merge when a refresh cannot load the checks', async () => {
        mockDetailFetch({ pr: makePr(), checks: [{ id: 'c1', name: 'build', status: 'success' }] });
        await act(async () => { await renderDetail(); });
        await openMenu();
        expect(screen.getByTestId('pr-merge')).toBeEnabled();
        mockDetailFetch({ pr: makePr(), checks: 'error' });
        fireEvent.click(screen.getByTestId('pr-refresh'));
        fireEvent.click(screen.getByTestId('pr-more-actions'));
        await waitFor(() => expect(screen.getByTestId('pr-merge-disabled-reason')).toHaveTextContent('Checks could not be loaded'));
        expect(screen.getByTestId('pr-merge')).toBeDisabled();
    });
});
