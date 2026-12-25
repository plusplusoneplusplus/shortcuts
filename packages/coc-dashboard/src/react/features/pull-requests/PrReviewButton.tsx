/** Starts an AI review of a pull request with the provider the user picks. The review is the PR's chat. */

import { useEffect, useRef, useState } from 'react';
import { ConnectError } from '@connectrpc/connect';
import type { ReviewerScore } from '@plusplusoneplusplus/coc-api';
import { useAgentProviders } from '../../hooks/useAgentProviders';
import { useCocClient } from '../../repos/cloneRouting';
import { reviewTestingRpc } from '../../api/reviewTesting';
import { useDismiss } from '../../hooks/ui/useDismiss';
import { lookupCloneBaseUrl } from '../../repos/cloneRegistry';
import { PROVIDER_LABELS } from '../../shared/providerVisuals';
import { usePullRequestChatBinding } from './hooks/usePullRequestChatBinding';
import { buildPullRequestReviewPrompt, REVIEW_PROVIDERS } from './reviewPrompt';
import { tr } from '../../../i18n';

export interface PrReviewButtonProps {
    workspaceId: string;
    remoteUrl?: string | null;
    repoId: string;
    prId: string;
    prNumber?: number;
    prTitle?: string;
    baseSha: string;
    headSha: string;
    onStarted: () => void;
}

export function PrReviewButton({ workspaceId, remoteUrl, repoId, prId, prNumber, prTitle, baseSha, headSha, onStarted }: PrReviewButtonProps) {
    const { providers, loading, error: providersError } = useAgentProviders(lookupCloneBaseUrl(workspaceId));
    const { createChat, error: chatError } = usePullRequestChatBinding({ workspaceId, remoteUrl, repoId, prId, prNumber, prTitle });
    const [menuOpen, setMenuOpen] = useState(false);
    const [starting, setStarting] = useState(false);
    const [failed, setFailed] = useState(false);
    const rootRef = useRef<HTMLDivElement | null>(null);
    useDismiss(menuOpen, [rootRef], () => setMenuOpen(false));

    // How each did in the repo's review test.
    const client = useCocClient(workspaceId);
    const [scores, setScores] = useState<ReviewerScore[]>([]);
    const [scoresError, setScoresError] = useState<string | null>(null);
    useEffect(() => {
        if (!menuOpen) return;
        let current = true;
        setScoresError(null);
        reviewTestingRpc(client).getReviewTest({ repoId: workspaceId }).then(
            ({ test }) => { if (current) setScores(test?.scores ?? []); },
            error => { if (current) setScoresError(ConnectError.from(error).rawMessage); },
        );
        return () => { current = false; };
    }, [menuOpen, client, workspaceId]);
    const scoreOf = (id: string) => scores.find(score => score.reviewer?.provider === id && score.bugs > 0);
    const share = (id: string) => { const score = scoreOf(id); return score ? score.caughtBugs / score.bugs : -1; };

    const choices = REVIEW_PROVIDERS.filter(id => providers.some(p => p.id === id && p.enabled && p.available)).sort((a, b) => share(b) - share(a));
    const problem = providersError ?? (failed ? chatError : null);

    async function start(provider: string) {
        setStarting(true);
        setFailed(false);
        const prompt = buildPullRequestReviewPrompt({ number: String(prNumber ?? prId), baseSha, headSha });
        const taskId = await createChat(prompt, { mode: 'ask', provider });
        setStarting(false);
        if (!taskId) {
            setFailed(true);
            return;
        }
        setMenuOpen(false);
        onStarted();
    }

    return (
        <div className="relative" ref={rootRef}>
            <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                disabled={starting}
                onClick={() => { setFailed(false); setMenuOpen(open => !open); }}
                className="inline-flex h-7 items-center rounded-full border border-gray-300 px-3 text-[12px] font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-60 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
                data-testid="pr-review-button"
            >
                {starting ? tr('pullRequests.reviewStarting') : tr('pullRequests.review')}
            </button>
            {menuOpen && (
                <div
                    role="menu"
                    className="absolute right-0 top-full z-50 mt-1 w-56 rounded-lg border border-gray-200 bg-white py-1 text-[13px] shadow-lg dark:border-gray-700 dark:bg-gray-900"
                    data-testid="pr-review-menu"
                >
                    {problem ? (
                        <p role="alert" className="m-0 px-3 py-1.5 text-red-600 dark:text-red-400">{problem}</p>
                    ) : loading ? (
                        <p className="m-0 px-3 py-1.5 text-gray-500">{tr('common.loadingDots')}</p>
                    ) : choices.length === 0 ? (
                        <p className="m-0 px-3 py-1.5 text-gray-500">{tr('pullRequests.noReviewProvider')}</p>
                    ) : choices.map(id => {
                        const score = scoreOf(id);
                        return (
                        <button
                            key={id}
                            type="button"
                            role="menuitem"
                            disabled={starting}
                            onClick={() => void start(id)}
                            className="block w-full px-3 py-1.5 text-left text-gray-800 hover:bg-gray-100 disabled:opacity-60 dark:text-gray-200 dark:hover:bg-gray-800"
                            data-testid={`pr-review-with-${id}`}
                        >
                            {PROVIDER_LABELS[id]}
                            {score && <span className="float-right text-gray-500">{tr('reviewTesting.caughtNote', { caught: score.caughtBugs, bugs: score.bugs })}</span>}
                        </button>
                        );
                    })}
                    {scoresError && <p role="alert" className="m-0 break-words px-3 py-1.5 text-red-600 dark:text-red-400">{scoresError}</p>}
                </div>
            )}
        </div>
    );
}
