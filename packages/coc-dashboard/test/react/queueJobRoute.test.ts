import { describe, expect, it } from 'vitest';
import { queueJobHash } from '../../src/react/queue/queueJobRoute';
import { parseActivityDeepLink } from '../../src/react/layout/dashboardRoutes';

describe('queueJobHash', () => {
    it.each(['chat', 'run-script', 'dream-run', 'pr-classification', 'unknown'])('opens %s on the existing conversation route with the owning clone', type => {
        const route = 'remote:server-a:ws-alpha';
        const hash = queueJobHash(route, { id: 'job/one', type });
        expect(hash).toBe('#repos/remote%3Aserver-a%3Aws-alpha/chats/queue_job%2Fone');
        expect(parseActivityDeepLink(hash)).toBe('queue_job/one');
    });
    it('preserves a supplied process id and avoids double queue prefixes', () => {
        expect(queueJobHash('group-alpha', { id: 'queue_job' })).toBe('#repos/group-alpha/chats/queue_job');
        expect(queueJobHash('ws-alpha', { id: 'job', processId: 'actual-process' })).toBe('#repos/ws-alpha/chats/actual-process');
    });
    it('opens run-workflow queue tasks (work items) on the chat route', () => {
        expect(queueJobHash('ws-alpha', { id: 'job', type: 'run-workflow' })).toBe('#repos/ws-alpha/chats/queue_job');
        expect(queueJobHash('ws-alpha', { id: 'job', type: 'run-workflow', payload: { workItemId: 'item' } })).toBe('#repos/ws-alpha/chats/queue_job');
    });
});
