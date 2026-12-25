/* @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { agents, binding, useAgentProviders, baseUrls, getReviewTest } = vi.hoisted(() => ({
    agents: { providers: [] as any[], loading: false, error: null as string | null },
    binding: { createChat: vi.fn(), error: null as string | null },
    useAgentProviders: vi.fn(),
    baseUrls: { of: vi.fn() },
    getReviewTest: vi.fn(),
}));
vi.mock('../../../../src/react/repos/cloneRouting', () => ({ useCocClient: () => baseUrls }));
vi.mock('../../../../src/react/api/reviewTesting', () => ({ reviewTestingRpc: () => ({ getReviewTest }) }));
vi.mock('../../../../src/react/hooks/useAgentProviders', () => ({ useAgentProviders }));
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({ lookupCloneBaseUrl: baseUrls.of }));
vi.mock('../../../../src/react/features/pull-requests/hooks/usePullRequestChatBinding', () => ({
    usePullRequestChatBinding: () => binding,
}));

import { PrReviewButton } from '../../../../src/react/features/pull-requests/PrReviewButton';
import { buildPullRequestReviewPrompt } from '../../../../src/react/features/pull-requests/reviewPrompt';

const provider = (id: string, enabled = true, available = true) => ({ id, label: id, enabled, available });

function open(onStarted = vi.fn()) {
    render(<PrReviewButton workspaceId="ws" repoId="ws" prId="142" prNumber={142} prTitle="Add retry" baseSha="aaa" headSha="bbb" onStarted={onStarted} />);
    fireEvent.click(screen.getByTestId('pr-review-button'));
    return onStarted;
}

describe('PrReviewButton', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        Object.assign(agents, { loading: false, error: null, providers: [provider('copilot'), provider('codex'), provider('claude')] });
        binding.error = null;
        useAgentProviders.mockImplementation(() => agents);
        baseUrls.of.mockReturnValue('http://remote');
        getReviewTest.mockResolvedValue({});
    });

    it('starts a read-only review with the picked provider', async () => {
        binding.createChat.mockResolvedValue('task-1');
        const onStarted = open();
        await act(async () => { fireEvent.click(screen.getByTestId('pr-review-with-codex')); });

        expect(binding.createChat).toHaveBeenCalledWith(
            buildPullRequestReviewPrompt({ number: '142', baseSha: 'aaa', headSha: 'bbb' }),
            { mode: 'ask', provider: 'codex' },
        );
        expect(onStarted).toHaveBeenCalledOnce();
        expect(screen.queryByTestId('pr-review-menu')).not.toBeInTheDocument();
    });

    it('offers only providers that the server of the repo can run', () => {
        agents.providers = [provider('copilot', false), provider('codex', true, false), provider('claude'), provider('freehand')];
        open();
        expect(useAgentProviders).toHaveBeenCalledWith('http://remote');
        expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Claude']);
    });

    it('says so when no provider is on', () => {
        agents.providers = [provider('copilot', false)];
        open();
        expect(screen.getByTestId('pr-review-menu')).toHaveTextContent('No AI provider is on');
    });

    it('shows why the providers could not be read instead of a guess', () => {
        agents.error = 'server unreachable';
        open();
        expect(screen.getByRole('alert')).toHaveTextContent('server unreachable');
        expect(screen.queryByRole('menuitem')).not.toBeInTheDocument();
    });

    it('can start only one review at a time', async () => {
        let finish!: (id: string) => void;
        binding.createChat.mockReturnValue(new Promise(resolve => { finish = resolve; }));
        const onStarted = open();
        fireEvent.click(screen.getByTestId('pr-review-with-claude'));
        await waitFor(() => expect(screen.getByTestId('pr-review-button')).toBeDisabled());
        fireEvent.click(screen.getByTestId('pr-review-with-codex'));
        expect(binding.createChat).toHaveBeenCalledOnce();
        await act(async () => { finish('task-1'); });
        expect(onStarted).toHaveBeenCalledOnce();
    });

    it('keeps the menu open with the error when the review cannot start', async () => {
        binding.createChat.mockImplementation(async () => { binding.error = 'queue is full'; return null; });
        const onStarted = open();
        await act(async () => { fireEvent.click(screen.getByTestId('pr-review-with-claude')); });
        expect(screen.getByRole('alert')).toHaveTextContent('queue is full');
        expect(onStarted).not.toHaveBeenCalled();
    });
});

describe('buildPullRequestReviewPrompt', () => {
    it('reads the change by commit and the rules from the base commit only', () => {
        const prompt = buildPullRequestReviewPrompt({ number: '142', baseSha: 'aaa', headSha: 'bbb' });
        expect(prompt).toContain('git diff aaa...bbb');
        expect(prompt).toContain('git show aaa:REVIEW.md');
        expect(prompt).not.toContain('bbb:REVIEW.md');
        expect(prompt).toContain('refs/pull/142/head');
    });

    it('puts the best reviewer of the repo first', async () => {
        const score = (id: string, caughtBugs: number, bugs: number) => ({ reviewer: { provider: id }, caughtBugs, bugs });
        getReviewTest.mockResolvedValue({ test: { scores: [score('claude', 3, 10), score('codex', 6, 10)] } });
        open();
        await waitFor(() => expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
            'Codex6 of 10 bugs', 'Claude3 of 10 bugs', 'Copilot',
        ]));
        expect(getReviewTest).toHaveBeenCalledWith({ repoId: 'ws' });
    });

    it('still reviews when the test results cannot be read, and says why', async () => {
        getReviewTest.mockRejectedValue(new Error('server is away'));
        open();
        expect(await screen.findByRole('alert')).toHaveTextContent('server is away');
        expect(screen.getAllByRole('menuitem')).toHaveLength(3);
    });
});
