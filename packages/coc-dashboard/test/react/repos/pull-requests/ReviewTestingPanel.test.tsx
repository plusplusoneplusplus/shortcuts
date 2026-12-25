/* @vitest-environment jsdom */
/** The Review testing page on the mock ReviewTestingService. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError, createClient, createRouterTransport, type ServiceImpl } from '@connectrpc/connect';
import { ReviewTestingService, ReviewTestState, TestReviewState } from '@plusplusoneplusplus/coc-api';
import { createMockReviewTestingService } from '@plusplusoneplusplus/coc-api/mock';

const { agents, rpc, live } = vi.hoisted(() => ({
    agents: { providers: [] as unknown[], loading: false, error: null as string | null },
    rpc: { client: undefined as unknown },
    live: { read: null as null | (() => unknown), stop: vi.fn() },
}));
vi.mock('../../../../src/react/hooks/useAgentProviders', () => ({ useAgentProviders: () => agents }));
vi.mock('../../../../src/react/repos/cloneRouting', () => ({ useCocClient: () => rpc }));
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({ lookupCloneBaseUrl: () => undefined }));
vi.mock('../../../../src/react/api/reviewTesting', () => ({ reviewTestingRpc: () => rpc.client }));
vi.mock('../../../../src/react/api/liveRead', () => ({
    startLiveRead: ({ read }: { read: () => unknown }) => { live.read = read; return { stop: live.stop }; },
}));

import { ReviewTestingPanel } from '../../../../src/react/features/pull-requests/ReviewTestingPanel';

type Service = ServiceImpl<typeof ReviewTestingService>;
let service: Service;
const onOpen = vi.fn();

const provider = (id: string, enabled = true) => ({ id, label: id, enabled, available: true });

function show(change: Partial<Service> = {}) {
    service = { ...service, ...change };
    rpc.client = createClient(ReviewTestingService, createRouterTransport(({ service: add }) => { add(ReviewTestingService, service); }));
    return render(<ReviewTestingPanel workspaceId="ws" onOpenPullRequest={onOpen} />);
}
async function find() {
    fireEvent.click(await screen.findByTestId('review-testing-find'));
    await waitFor(() => expect(screen.getAllByTestId('review-testing-bug')).toHaveLength(3));
    await waitFor(() => expect(screen.getByTestId('review-testing-run')).toBeEnabled());
}
async function run() {
    fireEvent.click(screen.getByTestId('review-testing-run'));
    await screen.findByTestId('review-testing-results');
}
const readAgain = async (times: number) => { for (let n = 0; n < times; n++) { await act(async () => { await live.read!(); }); } };

beforeEach(() => {
    vi.clearAllMocks();
    service = createMockReviewTestingService() as Service;
    Object.assign(agents, { providers: [provider('codex'), provider('claude'), provider('copilot', false)], loading: false, error: null });
});

describe('ReviewTestingPanel', () => {
    it('ticks the sure bugs and counts the reviews before the test starts', async () => {
        show();
        await find();
        expect(screen.getByLabelText('Test on #12')).toBeChecked();
        expect(screen.getByLabelText('Test on #9')).toBeChecked();
        expect(screen.getByLabelText('Test on #4')).not.toBeChecked();
        expect(screen.getAllByText(/unclear match/)).toHaveLength(1);
        // Copilot is off. 2 bugs and 2 clean pull requests, 2 reviewers.
        expect(screen.queryByLabelText('Copilot')).toBeNull();
        expect(screen.getByTestId('review-testing-cost')).toHaveTextContent('Up to 8 reviews');
        fireEvent.click(screen.getByLabelText('Codex'));
        expect(screen.getByTestId('review-testing-cost')).toHaveTextContent('Up to 4 reviews');
        expect(screen.queryByTestId('review-testing-find')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: '#12' }));
        expect(onOpen).toHaveBeenCalledWith(12);
    });

    it('runs the picked bugs and shows who caught what', async () => {
        const start = vi.fn(service.startReviewTest!);
        const save = vi.fn(service.setReviewTestCases!);
        show({ startReviewTest: start, setReviewTestCases: save });
        await find();
        await run();
        expect(save.mock.calls[0][0].fixCommitShas).toHaveLength(2);
        expect(start.mock.calls[0][0].reviewers.map(one => one.provider)).toEqual(['claude', 'codex']);
        expect(screen.getByTestId('review-testing-verdict')).toHaveTextContent('0 of 8 reviews done');
        expect(screen.queryByTestId('review-testing-run')).toBeNull();

        await readAgain(8);
        const [claude, codex] = screen.getAllByTestId('review-testing-score');
        expect(claude).toHaveTextContent('2 of 2');
        expect(codex).toHaveTextContent('1 of 2');
        expect(claude).toHaveTextContent('1m 30s');
        expect(screen.getByTestId('review-testing-verdict')).toHaveTextContent('Too close to call.');
        const changes = screen.getAllByTestId('review-testing-change');
        expect(changes).toHaveLength(4);
        expect(changes[0]).toHaveTextContent('Caught by Claude, Codex: Fix search missing archived chats');
        expect(changes[1]).toHaveTextContent('Caught by Claude: Fix uploads sent twice');
        expect(within(changes[1]).getByText('No findings')).toBeInTheDocument();
        expect(changes[3]).toHaveTextContent('No known bug');
        expect(live.stop).toHaveBeenCalled();
    });

    it('stops a test and goes on with the same reviewers', async () => {
        const start = vi.fn(service.startReviewTest!);
        show({ startReviewTest: start });
        await find();
        fireEvent.click(screen.getByLabelText('Claude'));
        await run();
        fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
        await screen.findByRole('button', { name: 'Stop' });
        expect(start).toHaveBeenCalledTimes(2);
        expect(start.mock.calls[1][0].reviewers.map(one => one.provider)).toEqual(['codex']);
    });

    it('names the clear winner, and a reviewer that could not review', async () => {
        show({
            getReviewTest: () => ({
                test: {
                    state: ReviewTestState.DONE,
                    scores: [
                        { reviewer: { provider: 'claude', model: 'opus' }, caughtBugs: 9, bugs: 10, falseAlarms: 5, cleanPullRequests: 10, seconds: 60, isClearlyBest: true },
                        { reviewer: { provider: 'codex' } },
                    ],
                    reviews: [{ reviewer: 1, commitSha: 'a', state: TestReviewState.FAILED, error: 'Not signed in' }],
                },
            }),
        });
        expect(await screen.findByTestId('review-testing-verdict')).toHaveTextContent('Claude · opus is clearly the best here.');
        expect(screen.getAllByTestId('review-testing-score')[0]).toHaveTextContent('0.5');
        expect(screen.getByRole('alert')).toHaveTextContent('Codex could not review: Not signed in');
    });

    it('keeps the bugs of an earlier visit', async () => {
        const first = show();
        await find();
        await run();
        first.unmount();
        show();
        await screen.findByTestId('review-testing-results');
        fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
        await screen.findByTestId('review-testing-run');
        expect(screen.getAllByTestId('review-testing-bug')).toHaveLength(2);
        expect(screen.getByLabelText('Test on #12')).toBeChecked();
    });

    it('says why the search failed, and loads again after a failed load', async () => {
        const load = vi.fn(service.getReviewTestCases!).mockImplementationOnce(() => { throw new ConnectError('server is away', Code.Unavailable); });
        show({
            getReviewTestCases: load,
            listPastBugs: () => { throw new ConnectError('This clone has only part of the history.', Code.FailedPrecondition); },
        });
        expect(await screen.findByRole('alert')).toHaveTextContent('server is away');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        fireEvent.click(await screen.findByTestId('review-testing-find'));
        expect(await screen.findByRole('alert')).toHaveTextContent('This clone has only part of the history.');
    });

    describe('rules', () => {
        /** A finished test on all three bugs: Claude caught them all, Codex only the first. */
        async function finish() {
            await find();
            fireEvent.click(screen.getByLabelText('Test on #4'));
            await run();
            await readAgain(12);
        }

        it('are suggested by a reviewer that missed bugs, tested, and opened as a pull request', async () => {
            const open = vi.fn(service.createReviewRulesPullRequest!);
            const suggest = vi.fn(service.startReviewRuleTest!);
            show({ createReviewRulesPullRequest: open, startReviewRuleTest: suggest });
            await finish();
            const rules = within(screen.getByTestId('review-testing-rules'));
            // Claude missed nothing. Codex missed two: one to learn from, five left and one to write the rules.
            expect(rules.queryByRole('combobox')).toBeNull();
            expect(rules.getByRole('status')).toHaveTextContent('Up to 6 reviews');
            fireEvent.click(rules.getByTestId('review-testing-suggest'));
            await waitFor(() => expect(rules.getByRole('status')).toHaveTextContent('Writing rules'));
            expect(suggest.mock.calls[0][0].reviewer).toBe(1);
            expect(screen.queryByTestId('review-testing-find')).toBeNull();
            expect(rules.queryByTestId('review-testing-suggest')).toBeNull();

            await readAgain(1);
            expect(rules.getByRole('status')).toHaveTextContent('0 of 5 reviews done');
            expect(rules.queryByTestId('review-testing-open-rules')).toBeNull();
            await readAgain(1);
            const [before, after] = rules.getAllByTestId('review-testing-score');
            expect(before).toHaveTextContent('Without rules1 of 2');
            expect(after).toHaveTextContent('With rules2 of 2');
            expect(rules.getByTestId('review-testing-rules-verdict')).toHaveTextContent('Too close to say');

            fireEvent.click(rules.getByRole('checkbox'));
            expect(rules.getByTestId('review-testing-open-rules')).toBeDisabled();
            fireEvent.click(rules.getByRole('checkbox'));
            fireEvent.change(rules.getByLabelText('Edit rule'), { target: { value: 'Check the cache.' } });
            fireEvent.click(rules.getByTestId('review-testing-open-rules'));
            expect(await rules.findByRole('link', { name: 'View pull request' })).toHaveAttribute('href', 'https://github.com/acme/app/pull/21');
            expect(open.mock.calls[0][0].rules).toEqual(['Check the cache.']);
        });

        it('go on after a stop with the reviewer they came from', async () => {
            const suggest = vi.fn(service.startReviewRuleTest!);
            show({ startReviewRuleTest: suggest });
            await finish();
            fireEvent.click(screen.getByTestId('review-testing-suggest'));
            const rules = within(screen.getByTestId('review-testing-rules'));
            fireEvent.click(await rules.findByRole('button', { name: 'Stop' }));
            fireEvent.click(await rules.findByRole('button', { name: 'Continue' }));
            await waitFor(() => expect(suggest).toHaveBeenCalledTimes(2));
            expect(suggest.mock.calls[1][0].reviewer).toBe(1);
        });

        it('are not offered when no reviewer missed two bugs', async () => {
            show();
            await find();
            await run();
            await readAgain(8);
            expect(screen.queryByTestId('review-testing-rules')).toBeNull();
        });
    });
});
