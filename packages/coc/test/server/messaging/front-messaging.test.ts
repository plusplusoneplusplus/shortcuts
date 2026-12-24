import { describe, expect, it, vi } from 'vitest';
import type { AskUserEmitControl, AskUserSSEPayload } from '../../../src/server/llm-tools/ask-user-tool';
import { createBotControlMetadata } from '../../../src/server/messaging/bot-control-metadata';
import { FrontMessaging, type FrontMessagingDeps } from '../../../src/server/messaging/front-messaging';
import { TeamsReactionLaunchError } from '../../../src/server/messaging/teams-reaction-launch';

const ORIGIN = { connector: 'whatsapp' as const, chatKey: '1@g.us' };
const question = (questionId: string) => ({ questionId, batchId: 'b', question: '?', type: 'text' }) as unknown as AskUserSSEPayload;
const REQUEST = {
    kind: 'admit', source: 'whatsapp', taskId: 't1', workspaceId: 'w1', processId: 'queue_t1', followUp: false,
    text: 'Run the tests', mode: null, images: {},
};

/** `coc-server`'s side is `answer`; `order` has every step in the order it happened. */
function setup(answer: (op: string, input: any) => unknown = () => null, chats: Record<string, any> = {}, over: Partial<FrontMessagingDeps> = {}) {
    const order: unknown[] = [];
    const store = {
        getProcess: async (id: string) => chats[id],
        updateProcess: vi.fn(async (id: string, change: object) => { Object.assign(chats[id], change); }),
    };
    const messaging = new FrontMessaging({
        store: store as never,
        queueStored: async () => { order.push('stored'); },
        channel: {
            call: async (name: string, op: string, body: any) => {
                expect(name).toBe('messaging');
                const input = JSON.parse(body.input);
                order.push([op, input]);
                return await answer(op, input) as never;
            },
        },
    });
    const enqueue = vi.fn(async (request: { taskId: string }) => { order.push('queued'); return request.taskId; });
    const queries = messaging.front({
        controlsChats: () => false, projectOrchestrator: async () => undefined, enqueue: { whatsapp: enqueue },
        getTask: () => undefined, answerQuestions: async () => true, launchTeamsOwnCommand: async () => {},
        teamsReactionDispatcher: async () => { throw new Error('no skill'); }, launchTeamsReaction: async () => { throw new Error('no skill'); }, ...over,
    }).queries!;
    const ask = (name: string, input: object) => queries[name]({ input: JSON.stringify(input) });
    return { messaging, order, enqueue, ask, queries, store, chats };
}

/** A turn that waits for `ids`. */
function waiting(ids: string[]) {
    const open = new Map(ids.map(id => { const settled = Promise.withResolvers<void>(); return [id, settled] as const; }));
    let cancelled = () => {};
    const settle = (id: string) => { const one = open.get(id); open.delete(id); one?.resolve(); return !!one; };
    const control = {
        isPending: (id: string) => open.has(id),
        waitFor: (id: string) => open.get(id)?.promise ?? Promise.resolve(),
        answer: vi.fn(settle), skip: vi.fn(settle), resolveUnavailable: vi.fn(settle),
        onCancelAll: (listener: () => void) => { cancelled = listener; return () => {}; },
    } satisfies AskUserEmitControl;
    return { control, settle, end: () => cancelled() };
}

describe('jobs', () => {
    it('are handed over once coc-server has the queue they are in', async () => {
        const { messaging, order } = setup();
        await messaging.restore();
        const job = { processId: 'p', workspaceId: 'w1', origin: ORIGIN, taskId: 't' };
        await messaging.track(job);
        const result = { ...job, receiptId: 'r', repo: 'A', title: 'T', body: 'half \ud800 pair', status: 'completed' as const };
        await messaging.queueResult(result);
        await messaging.reconcile();
        expect(order).toEqual(['stored', ['restore', {}], 'stored', ['track', job], ['queue-result', result], ['reconcile', {}]]);
    });

    it('fail with coc-server, so that a result is not taken as told', async () => {
        const { messaging } = setup(() => { throw new Error('gone'); });
        await expect(messaging.queueResult({
            processId: 'p', workspaceId: 'w1', origin: ORIGIN, receiptId: 'r', repo: 'A', title: 'T', body: 'b', status: 'completed',
        })).rejects.toThrow('gone');
    });
});

describe('questions', () => {
    it('go where their turn came from', async () => {
        const { messaging } = setup((op, { requestId }) => op === 'origin' && requestId === 't1' ? JSON.stringify(ORIGIN) : null);
        expect(await messaging.locateOrigin({ processId: 'p', requestId: 't1' })).toEqual(ORIGIN);
        expect(await messaging.owns({ processId: 'p', requestId: 't1' })).toBe(true);
        expect(await messaging.owns({ processId: 'p', requestId: 't2' })).toBe(false);
    });

    it('stay in the dashboard when coc-server fails', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { messaging } = setup(() => { throw new Error('gone'); });
        expect(await messaging.relay({ processId: 'p', requestId: 't1', questions: [question('q1')] })).toBe(false);
        expect(logged).toHaveBeenCalledOnce();
        logged.mockRestore();
    });

    it('that a turn waits for are answered here and there', async () => {
        const { messaging, order, ask, chats } = setup(op => op === 'ask' ? true : null, { p: { pendingAskUser: ['q1', 'q2', 'q3', 'q4'].map(question) } });
        const { control, settle, end } = waiting(['q1', 'q2', 'q3', 'q4']);
        expect(await messaging.relay({ processId: 'p', requestId: 't1', questions: ['q1', 'q2', 'q3', 'q4'].map(question), control })).toBe(true);
        const { held } = (order[0] as [string, { held: string }])[1];

        expect(await ask('messaging-held-answer', { held, questionId: 'q1', outcome: { answer: 'yes' } })).toBe(true);
        expect(control.answer).toHaveBeenCalledWith('q1', 'yes');
        expect(await ask('messaging-held-answer', { held, questionId: 'q2', outcome: { skipped: true } })).toBe(true);
        expect(control.skip).toHaveBeenCalledWith('q2');
        expect(await ask('messaging-held-answer', { held, questionId: 'q3', outcome: { unavailable: true } })).toBe(true);
        expect(control.resolveUnavailable).toHaveBeenCalledWith('q3');
        expect(chats.p.pendingAskUser).toEqual([question('q4')]);

        settle('q4');
        await vi.waitFor(() => expect(order).toContainEqual(['question-settled', { held, questionId: 'q4' }]));
        expect(await ask('messaging-held-answer', { held, questionId: 'q4', outcome: { answer: 'late' } })).toBe(false);
        end();
        await vi.waitFor(() => expect(order.at(-1)).toEqual(['turn-ended', { held }]));
        expect(await ask('messaging-held-answer', { held, questionId: 'q4', outcome: { answer: 'late' } })).toBe(false);
    });

    it('that wait in their chat are answered like in the dashboard', async () => {
        const answerQuestions = vi.fn(async () => true);
        const { ask } = setup(undefined, {}, { answerQuestions });
        const answers = [{ questionId: 'q1', answer: 'yes' }];
        expect(await ask('messaging-answers', { processId: 'p', batchId: 'b', answers })).toBe(true);
        expect(answerQuestions).toHaveBeenCalledWith('p', 'b', answers);
    });
});

describe('requests', () => {
    it('are answered once coc-server has their task', async () => {
        const { ask, order, enqueue } = setup();
        expect(await ask('messaging-request', { ...REQUEST, images: { imageTempDir: '/tmp/x' } })).toEqual({ outcome: 'admitted' });
        expect(order).toEqual(['queued', 'stored']);
        expect(enqueue).toHaveBeenCalledWith({
            workspaceId: 'w1', text: 'Run the tests', mode: undefined, processId: 'queue_t1', taskId: 't1', botControl: undefined, images: { imageTempDir: '/tmp/x' },
        }, false);
    });

    it('are refused only when they are not queued', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const enqueue = { whatsapp: async () => { throw new Error('observer'); } };
        expect(await setup(undefined, {}, { enqueue }).ask('messaging-request', REQUEST)).toEqual({ outcome: 'refused', error: 'observer' });
        expect(await setup(undefined, {}, { enqueue, getTask: () => ({}) as never }).ask('messaging-request', REQUEST)).toEqual({ outcome: 'admitted' });
        // One this process has no way to queue is a mistake, not a refusal.
        await expect(setup().ask('messaging-request', { ...REQUEST, source: 'teams' })).rejects.toThrow('teams');
        logged.mockRestore();
    });

    it('make the chat WhatsApp\'s when bridges control chats', async () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const free = { id: 'free', metadata: { workspaceId: 'w1' } } as any;
        const taken = { id: 'taken', metadata: { workspaceId: 'w1' } } as any;
        const { ask, enqueue, chats } = setup(undefined, { free, taken }, { controlsChats: () => true });
        await ask('messaging-request', REQUEST);
        expect(enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ botControl: expect.objectContaining({ source: 'whatsapp' }) }), false);

        expect(await ask('messaging-request', { ...REQUEST, processId: 'free', followUp: true })).toEqual({ outcome: 'admitted' });
        expect(chats.free.metadata.botControl).toMatchObject({ source: 'whatsapp' });
        expect(enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ processId: 'free', botControl: undefined }), true);

        chats.taken.metadata.botControl = createBotControlMetadata('teams');
        expect(await ask('messaging-request', { ...REQUEST, processId: 'taken', followUp: true })).toEqual({ outcome: 'refused', error: expect.stringContaining('controlled') });
        // Its first task still waits, so there is no chat to claim.
        expect(await ask('messaging-request', { ...REQUEST, processId: 'queue_t0', followUp: true })).toEqual({ outcome: 'admitted' });
        expect(enqueue).toHaveBeenCalledTimes(3);
        logged.mockRestore();
    });

    it('go to the project\'s chat, which may not exist', async () => {
        const { ask, queries } = setup(undefined, {}, { projectOrchestrator: async id => id === 'p1' ? 'chat' : undefined });
        expect(await ask('messaging-project-chat', { workspaceId: 'p1' })).toBe('chat');
        expect(await ask('messaging-project-chat', { workspaceId: 'w1' })).toBeNull();
        expect(await ask('messaging-controls-chats', {})).toBe(false);
        expect(await queries['messaging-project-chat']({})).toBeUndefined();
    });
});

describe('own Teams commands', () => {
    const command = { workspaceId: 'w1', id: 'ic3-command-1', prompt: 'explain', conversationId: 'ic3-chat-1' };

    it('are queued here, and coc-server has the task when it hears back', async () => {
        const launchTeamsOwnCommand = vi.fn(async () => { order.push('queued'); });
        const { ask, order } = setup(undefined, {}, { launchTeamsOwnCommand });
        expect(await ask('teams-own-command', command)).toBeNull();
        expect(launchTeamsOwnCommand).toHaveBeenCalledWith('w1', 'ic3-command-1', 'explain', expect.any(AbortSignal), 'ic3-chat-1');
        expect(order).toEqual(['queued', 'stored']);
    });

    it('that cannot be queued fail', async () => {
        const { ask } = setup(undefined, {}, { launchTeamsOwnCommand: async () => { throw new Error('no workspace'); } });
        await expect(ask('teams-own-command', command)).rejects.toThrow('no workspace');
    });

    it('have their status in coc-server', async () => {
        const status = { state: 'connected', trouter: { state: 'registered', error: null } };
        const { messaging } = setup(op => op === 'own-commands-status' ? status : null);
        expect(await messaging.ownCommandsStatus()).toEqual(status);
    });
});

describe('Robot reactions in Teams', () => {
    const request = { requestId: 'teams-reaction-1', messageContext: '{}' };
    const job = { workspaceId: 'w1', processId: 'queue_teams-reaction-1' };

    it('get their chat here, and coc-server has the task when it hears back', async () => {
        const launchTeamsReaction = vi.fn(async () => { order.push('queued'); return job; });
        const { ask, order } = setup(undefined, {}, { launchTeamsReaction });
        expect(await ask('teams-reaction', request)).toEqual(job);
        expect(launchTeamsReaction).toHaveBeenCalledWith('teams-reaction-1', '{}', expect.any(AbortSignal));
        expect(order).toEqual(['queued', 'stored']);
    });

    it('are refused only when their chat surely is not queued', async () => {
        const failing = (outcome: 'not-admitted' | 'unknown') =>
            setup(undefined, {}, { launchTeamsReaction: async () => { throw new TeamsReactionLaunchError(new Error('no skill'), outcome); } });
        expect(await failing('not-admitted').ask('teams-reaction', request)).toEqual({ refused: 'no skill' });
        await expect(failing('unknown').ask('teams-reaction', request)).rejects.toThrow('no skill');
    });

    it('have their skill here and their status in coc-server', async () => {
        const skill = { workspaceId: 'w1', workingDirectory: '/w1', dispatcherSkill: 'go', dispatcherSkillPath: '/skills/go/SKILL.md' };
        const status = { state: 'connected', trouter: { state: 'registered', error: null } };
        const { ask, messaging } = setup(op => op === 'reactions-status' ? status : null, {}, { teamsReactionDispatcher: async () => skill });
        expect(await ask('teams-reaction-dispatcher', {})).toEqual(skill);
        expect(await messaging.reactionsStatus()).toEqual(status);
    });
});
