/** Tests AI reviewers on the repo's past bugs: pick the bugs, pick the reviewers, see who catches what. */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ConnectError } from '@connectrpc/connect';
import { ReviewTestState, type PastBug, type ReviewRuleTest, type ReviewTest, type TestedReviewer } from '@plusplusoneplusplus/coc-api';
import { useAgentProviders } from '../../hooks/useAgentProviders';
import { useCocClient } from '../../repos/cloneRouting';
import { lookupCloneBaseUrl } from '../../repos/cloneRegistry';
import { startLiveRead } from '../../api/liveRead';
import { reviewTestingRpc } from '../../api/reviewTesting';
import { PROVIDER_LABELS } from '../../shared/providerVisuals';
import { Button } from '../../ui';
import { REVIEW_PROVIDERS } from './reviewPrompt';
import { ReviewRules } from './ReviewRules';
import { ReviewTestResults } from './ReviewTestResults';
import { tr } from '../../../i18n';

const READ_EVERY_MS = 5_000;
/** How many bugs one search looks for before it stops. */
const BUGS_PER_SEARCH = 20;
/** The server takes at most this many. */
const MAX_BUGS = 50;
/** A cause that is ticked without the user: it wrote most of what the fix removed. */
const SURE = 0.8;

const fixOf = (bug: PastBug) => bug.fix!.commitSha;
const words = (error: unknown) => ConnectError.from(error).rawMessage;

export interface ReviewTestingPanelProps {
    workspaceId: string;
    onOpenPullRequest: (number: number) => void;
    /** Back to the list, where there is no room for both. */
    onBack?: () => void;
}

export function ReviewTestingPanel({ workspaceId, onOpenPullRequest, onBack }: ReviewTestingPanelProps) {
    const client = useCocClient(workspaceId);
    const rpc = useMemo(() => reviewTestingRpc(client), [client]);
    const { providers, loading: providersLoading, error: providersError } = useAgentProviders(lookupCloneBaseUrl(workspaceId));
    const choices = REVIEW_PROVIDERS.filter(id => providers.some(p => p.id === id && p.enabled && p.available));

    const [loaded, setLoaded] = useState(false);
    const [test, setTest] = useState<ReviewTest | undefined>();
    const [ruleTest, setRuleTest] = useState<ReviewRuleTest | undefined>();
    const [bugs, setBugs] = useState<PastBug[]>([]);
    const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
    const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
    const [search, setSearch] = useState<{ token: string; checked: number; total: number } | null>(null);
    const [busy, setBusy] = useState<'search' | 'start' | 'stop' | 'rules' | 'pull-request' | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    /** Ends a search, and drops answers that come after the panel is gone. */
    const searching = useRef<AbortController | null>(null);

    const show = (latest: { test?: ReviewTest; ruleTest?: ReviewRuleTest }) => { setTest(latest.test); setRuleTest(latest.ruleTest); };

    useEffect(() => {
        let current = true;
        setLoaded(false);
        setError(null);
        Promise.all([rpc.getReviewTestCases({ repoId: workspaceId }), rpc.getReviewTest({ repoId: workspaceId })]).then(([{ cases }, latest]) => {
            if (!current) return;
            setBugs(cases?.bugs ?? []);
            setPicked(new Set(cases?.bugs.map(fixOf)));
            show(latest);
            setLoaded(true);
        }, failure => { if (current) setError(words(failure)); });
        return () => { current = false; searching.current?.abort(); };
    }, [rpc, workspaceId, attempt]);

    const running = test?.state === ReviewTestState.RUNNING;
    const reading = running || ruleTest?.state === ReviewTestState.RUNNING;
    useEffect(() => {
        if (!reading) return;
        let current = true;
        const read = async () => {
            try {
                const latest = await rpc.getReviewTest({ repoId: workspaceId });
                if (current) { show(latest); setError(null); }
            } catch (failure) {
                if (current) setError(words(failure));
            }
        };
        const live = startLiveRead({ read, everyMs: READ_EVERY_MS, readNow: false });
        return () => { current = false; live.stop(); };
    }, [rpc, workspaceId, reading]);

    async function act(what: NonNullable<typeof busy>, work: () => Promise<void>) {
        setBusy(what);
        setError(null);
        try {
            await work();
        } catch (failure) {
            setError(words(failure));
        }
        setBusy(null);
    }

    const findBugs = () => act('search', async () => {
        const controller = new AbortController();
        searching.current = controller;
        const known = new Set(bugs.map(fixOf));
        let token = search?.token ?? '';
        let found = 0;
        do {
            const page = await rpc.listPastBugs({ repoId: workspaceId, pageToken: token, pageSize: 10 });
            if (controller.signal.aborted) return;
            const fresh = page.bugs.filter(bug => !known.has(fixOf(bug)));
            fresh.forEach(bug => known.add(fixOf(bug)));
            setBugs(before => [...before, ...fresh]);
            setPicked(before => new Set([...before, ...fresh.filter(bug => bug.confidence >= SURE).map(fixOf)].slice(0, MAX_BUGS)));
            token = page.nextPageToken;
            found += fresh.length;
            setSearch({ token, checked: page.checkedFixes, total: page.totalFixes });
        } while (token && found < BUGS_PER_SEARCH);
    });

    const reviewers = choices.filter(id => !left.has(id));
    const start = async (who: TestedReviewer[] | Array<{ provider: string }>) => {
        show(await rpc.startReviewTest({ repoId: workspaceId, reviewers: who }));
    };
    const run = () => act('start', async () => {
        await rpc.setReviewTestCases({ repoId: workspaceId, fixCommitShas: bugs.map(fixOf).filter(fix => picked.has(fix)) });
        await start(reviewers.map(provider => ({ provider })));
    });
    const goOn = () => act('start', () => start(test!.scores.map(score => score.reviewer!)));
    const stop = () => act('stop', async () => { show(await rpc.stopReviewTest({ repoId: workspaceId })); });
    const suggestRules = (reviewer: number) => act('rules', async () => {
        setRuleTest((await rpc.startReviewRuleTest({ repoId: workspaceId, reviewer })).ruleTest);
    });
    const openRules = (rules: string[]) => act('pull-request', async () => {
        setRuleTest((await rpc.createReviewRulesPullRequest({ repoId: workspaceId, rules })).ruleTest);
    });

    const toggle = (set: ReadonlySet<string>, id: string) => {
        const next = new Set(set);
        if (!next.delete(id)) next.add(id);
        return next;
    };
    const link = (number: number) => (
        <button type="button" className="font-semibold text-[#5b4bdb] hover:underline dark:text-[#9d92f5]" onClick={() => onOpenPullRequest(number)}>
            #{number}
        </button>
    );
    const finished = search !== null && !search.token;

    return (
        <div className="mx-auto flex max-w-3xl flex-col gap-4 p-4 text-sm text-gray-900 dark:text-gray-100" data-testid="review-testing-panel">
            <div className="flex items-center gap-2">
                {onBack && <Button variant="ghost" size="sm" onClick={onBack}>{tr('common.back')}</Button>}
                <h2 className="m-0 text-base font-semibold">{tr('reviewTesting.title')}</h2>
            </div>
            {error && (
                <div role="alert" className="flex items-center gap-2 break-words text-red-600 dark:text-red-400">
                    <span className="min-w-0 flex-1">{error}</span>
                    {!loaded && <Button variant="secondary" size="sm" onClick={() => setAttempt(n => n + 1)}>{tr('common.retry')}</Button>}
                </div>
            )}
            {!loaded && !error && <div role="status" className="text-gray-500">{tr('common.loadingDots')}</div>}
            {loaded && test && (
                <ReviewTestResults test={test} link={link} busy={busy !== null || reading && !running} onStop={() => void stop()} onContinue={() => void goOn()} />
            )}
            {loaded && test && !running && (
                <ReviewRules
                    test={test}
                    ruleTest={ruleTest}
                    busy={busy === 'rules' || busy === 'pull-request' ? busy : busy && 'other'}
                    onStart={reviewer => void suggestRules(reviewer)}
                    onStop={() => void stop()}
                    onOpenPullRequest={rules => void openRules(rules)}
                />
            )}
            {loaded && !reading && (
                <section className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900" aria-label={tr('reviewTesting.pastBugs')}>
                    <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 px-4 py-2 dark:border-gray-700">
                        <h3 className="m-0 text-sm font-semibold">{tr('reviewTesting.pastBugs')}</h3>
                        <span className="min-w-0 flex-1 text-xs text-gray-500" role="status">
                            {search && tr('reviewTesting.checkedFixes', { checked: search.checked, count: search.total })}
                        </span>
                        {!finished && (
                            <Button variant={bugs.length ? 'secondary' : 'primary'} size="sm" loading={busy === 'search'} disabled={busy !== null} onClick={() => void findBugs()} data-testid="review-testing-find">
                                {search ? tr('reviewTesting.findMore') : tr('reviewTesting.find')}
                            </Button>
                        )}
                    </div>
                    {bugs.length === 0 && (
                        <p className="m-0 px-4 py-3 text-gray-500">{finished ? tr('reviewTesting.noneFound') : tr('reviewTesting.intro')}</p>
                    )}
                    <ul className="m-0 list-none divide-y divide-gray-200 p-0 dark:divide-gray-700">
                        {bugs.map(bug => {
                            const fix = fixOf(bug);
                            const isPicked = picked.has(fix);
                            return (
                                <li key={fix} className="flex items-start gap-3 px-4 py-2" data-testid="review-testing-bug">
                                    <input
                                        type="checkbox"
                                        className="mt-1"
                                        checked={isPicked}
                                        disabled={busy === 'start' || (!isPicked && picked.size >= MAX_BUGS)}
                                        onChange={() => setPicked(before => toggle(before, fix))}
                                        aria-label={tr('reviewTesting.pick', { number: bug.cause!.number })}
                                    />
                                    <div className="min-w-0 flex-1 break-words">
                                        <div>{link(bug.cause!.number)} {bug.cause!.title}</div>
                                        <div className="text-xs text-gray-500 dark:text-gray-400">
                                            {link(bug.fix!.number)} {bug.fix!.title}
                                            {bug.confidence < SURE && <> · {tr('reviewTesting.unsure')}</>}
                                        </div>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                    {bugs.length > 0 && (
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-gray-200 px-4 py-3 dark:border-gray-700">
                            {providersError && <span role="alert" className="text-red-600 dark:text-red-400">{providersError}</span>}
                            {!providersError && !providersLoading && choices.length === 0 && <span className="text-gray-500">{tr('pullRequests.noReviewProvider')}</span>}
                            {!providersError && choices.map(id => (
                                <label key={id} className="inline-flex items-center gap-1.5">
                                    <input type="checkbox" checked={!left.has(id)} onChange={() => setLeft(before => toggle(before, id))} />
                                    {PROVIDER_LABELS[id]}
                                </label>
                            ))}
                            <span className="min-w-0 flex-1 text-right text-xs text-gray-500" data-testid="review-testing-cost">
                                {picked.size > 0 && reviewers.length > 0 && tr('reviewTesting.cost', { count: picked.size * 2 * reviewers.length })}
                            </span>
                            <Button size="sm" loading={busy === 'start'} disabled={busy !== null || !picked.size || !reviewers.length || providersLoading || Boolean(providersError)} onClick={() => void run()} data-testid="review-testing-run">
                                {tr('reviewTesting.run')}
                            </Button>
                        </div>
                    )}
                </section>
            )}
        </div>
    );
}
