import { beforeEach, describe, expect, it } from 'vitest';
import { resolveDashboardRoute, type RouteContext } from '../../../src/react/layout/dashboardRoutes';
import { isRestoredRoute, resetRestoredRouteForTests } from '../../../src/react/layout/restoredRoute';

function context(repoRouteState: Record<string, string>): RouteContext {
    return {
        queueState: { repoQueueMap: {}, repoHistoryMap: {}, selectedTaskIdByRepo: {} } as unknown as RouteContext['queueState'],
        selectedRepoId: null,
        repoRouteState,
        repoTabState: {},
        isSchedulesInSlide: () => false,
    };
}

describe('restored routes', () => {
    beforeEach(() => resetRestoredRouteForTests());

    it('marks a bare #repos/<id> expanded from the remembered route', () => {
        resolveDashboardRoute('#repos/ws-1', context({ 'ws-1': '/activity/queue_old' }));
        expect(isRestoredRoute('#repos/ws-1/activity/queue_old')).toBe(true);
    });

    it('does not mark a route the user asked for', () => {
        resolveDashboardRoute('#repos/ws-1/activity/queue_old', context({ 'ws-1': '/activity/queue_old' }));
        expect(isRestoredRoute('#repos/ws-1/activity/queue_old')).toBe(false);
    });

    it('does not mark the default tab when nothing is remembered', () => {
        resolveDashboardRoute('#repos/ws-1', context({}));
        expect(isRestoredRoute('#repos/ws-1/chats')).toBe(false);
    });
});
