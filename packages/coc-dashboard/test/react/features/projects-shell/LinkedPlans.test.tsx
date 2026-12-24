/** The big tasks split into linked pull requests on the project page. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { LinkedPartState, LinkedPlanSchema } from '@plusplusoneplusplus/coc-api';

const service = vi.hoisted(() => ({ listLinkedPlans: vi.fn(), retryLinkedPlanPart: vi.fn(), deleteLinkedPlan: vi.fn() }));
vi.mock('../../../../src/react/features/projects-shell/linkedPlanService', () => service);
const flag = vi.hoisted(() => ({ on: true }));
vi.mock('../../../../src/react/hooks/feature-flags/useLinkedPullRequestsEnabled', () => ({ useLinkedPullRequestsEnabled: () => flag.on }));

import { LinkedPlans } from '../../../../src/react/features/projects-shell/LinkedPlans';

const plan = create(LinkedPlanSchema, {
    id: 'p', title: 'Export chats', parts: [
        { id: '1', title: 'Store settings', state: LinkedPartState.MERGED, threadId: 'sandbox:rc1', pullRequestUrl: 'https://github.com/acme/app/pull/11' },
        { id: '2', title: 'Export service', state: LinkedPartState.STUCK, stuckReason: 'Its thread was deleted.', threadId: 'sandbox:rc2' },
        { id: '3', title: 'Export button', state: LinkedPartState.WAITING },
    ],
});
const open = vi.fn();
const show = () => render(<LinkedPlans projectId="group-p" onOpenThread={open} />);

describe('LinkedPlans', () => {
    beforeEach(() => {
        flag.on = true;
        open.mockReset();
        service.listLinkedPlans.mockReset().mockResolvedValue([plan]);
        service.retryLinkedPlanPart.mockReset().mockResolvedValue(undefined);
        service.deleteLinkedPlan.mockReset().mockResolvedValue(undefined);
    });
    afterEach(() => { cleanup(); vi.useRealTimers(); });

    it('lists the parts with their state, thread and pull request', async () => {
        show();
        const rows = await screen.findAllByTestId('linked-plan-part');
        expect(rows.map(row => row.textContent)).toEqual(['Store settings#11Merged', 'Export serviceIts thread was deleted. Try againStuck', 'Export buttonWaiting']);
        expect(screen.getByTestId('linked-plan-progress').textContent).toBe('1 of 3 merged');
        expect(within(rows[0]).getByRole('link').getAttribute('href')).toBe('https://github.com/acme/app/pull/11');
        fireEvent.click(within(rows[0]).getByTestId('linked-plan-open'));
        expect(open).toHaveBeenCalledWith('sandbox:rc1');
        expect(within(rows[2]).queryByTestId('linked-plan-open')).toBeNull();
        fireEvent.click(screen.getByTestId('linked-plan-toggle'));
        expect(screen.queryAllByTestId('linked-plan-part')).toEqual([]);
    });

    it('tries a stuck part again and shows what came of it', async () => {
        show();
        const retry = await screen.findByTestId('linked-plan-retry');
        const parts = plan.parts.map(part => part.id === '2' ? { ...part, state: LinkedPartState.WORKING, stuckReason: '' } : part);
        service.listLinkedPlans.mockResolvedValue([{ ...plan, parts }]);
        fireEvent.click(retry);
        await waitFor(() => expect(screen.queryByTestId('linked-plan-stuck')).toBeNull());
        expect(service.retryLinkedPlanPart).toHaveBeenCalledWith('group-p', 'p', '2', undefined);
    });

    it('stops a plan only after a confirmation', async () => {
        show();
        fireEvent.click(await screen.findByTestId('linked-plan-stop'));
        expect(service.deleteLinkedPlan).not.toHaveBeenCalled();
        service.listLinkedPlans.mockResolvedValue([]);
        fireEvent.click(screen.getByTestId('linked-plan-stop-confirm'));
        await waitFor(() => expect(screen.queryByTestId('linked-plan')).toBeNull());
        expect(service.deleteLinkedPlan).toHaveBeenCalledWith('group-p', 'p', undefined);
    });

    it('keeps the list when a refresh fails, and asks nothing while the feature is off', async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        show();
        await act(() => vi.advanceTimersByTimeAsync(0));
        service.listLinkedPlans.mockRejectedValue(new Error('offline'));
        await act(() => vi.advanceTimersByTimeAsync(10_000));
        expect(service.listLinkedPlans).toHaveBeenCalledTimes(2);
        expect(screen.getAllByTestId('linked-plan')).toHaveLength(1);
        warn.mockRestore();
        cleanup();

        flag.on = false;
        service.listLinkedPlans.mockClear();
        show();
        await act(() => vi.advanceTimersByTimeAsync(20_000));
        expect(service.listLinkedPlans).not.toHaveBeenCalled();
    });
});
