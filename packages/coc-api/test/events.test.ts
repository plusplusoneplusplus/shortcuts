import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createHandlerContext } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import {
    ChatService, EventService, ProjectService, WatchRequestSchema, createCocClient, createCocTransport, createEventService,
    type WatchResponse,
} from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

type Event = WatchResponse['event'] & { sub: string };

/** Reads a Watch stream into `events` until `stop` says so or the stream ends. */
function collect(stream: AsyncIterable<WatchResponse>, controller: AbortController, stop: (e: Event) => boolean = () => false) {
    const events: Event[] = [];
    const done = (async () => {
        try {
            for await (const res of stream) {
                const e = { ...res.event, sub: res.subscriptionId } as Event;
                events.push(e);
                if (stop(e)) {controller.abort();}
            }
        } catch (err) {
            if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
        }
    })();
    return { events, done };
}

describe('EventService.Watch on the mock server', () => {
    let server: MockCocServer;
    const client = <T extends Parameters<typeof createCocClient>[0]>(service: T) => createCocClient(service, createCocTransport({ baseUrl: server.url }));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('carries the chat list, one chat and the project list on one stream', async () => {
        const events = client(EventService);
        const controller = new AbortController();
        const { events: seen, done } = collect(events.watch({
            subscriptions: [
                { id: 'list', target: { case: 'chats', value: {} } },
                { id: 'open', target: { case: 'chat', value: { chatId: 'chat-global-1' } } },
                { id: 'projects', target: { case: 'projects', value: {} } },
            ],
        }, { signal: controller.signal }), controller, e => e.case === 'removedProjectId');

        await expect.poll(() => seen.filter(e => e.case === 'synced').map(e => e.sub).sort()).toEqual(['list', 'projects']);
        expect(seen[0]).toMatchObject({ case: 'heartbeat', sub: '' });
        expect(seen.some(e => e.sub === 'open' && e.case === 'chat' && e.value.id === 'chat-global-1')).toBe(true);
        expect(seen.filter(e => e.case === 'heartbeat')).toHaveLength(1);

        await client(ChatService).updateChat({ chat: { id: 'chat-global-1', title: 'Renamed on one stream' }, updateMask: { paths: ['title'] } });
        await expect.poll(() => seen.filter(e => e.case === 'chat' && e.value.title === 'Renamed on one stream').map(e => e.sub).sort())
            .toEqual(['list', 'open']);

        const { project } = await client(ProjectService).createProject({ name: 'Events garden' });
        await client(ProjectService).deleteProject({ id: project!.id });
        await done;
        expect(seen.some(e => e.sub === 'projects' && e.case === 'project' && e.value.name === 'Events garden')).toBe(true);
        expect(seen.at(-1)).toMatchObject({ sub: 'projects', case: 'removedProjectId', value: project!.id });
    });

    it('signals chat and project changes on a changes subscription', async () => {
        const controller = new AbortController();
        const { events: seen, done } = collect(client(EventService).watch({
            subscriptions: [
                { id: 'all', target: { case: 'changes', value: {} } },
                { id: 'projects', target: { case: 'changes', value: { topics: ['projects'] } } },
            ],
        }, { signal: controller.signal }), controller, e => e.sub === 'projects' && e.case === 'changed');
        await expect.poll(() => seen.filter(e => e.case === 'synced').map(e => e.sub).sort()).toEqual(['all', 'projects']);
        await client(ChatService).updateChat({ chat: { id: 'chat-global-1', title: 'Signalled' }, updateMask: { paths: ['title'] } });
        await done;
        const changed = seen.filter(e => e.case === 'changed').map(e => `${e.sub}:${e.value.topic}`);
        expect(changed).toContain('all:chats');
        expect(changed).toContain('projects:projects');
        expect(changed).not.toContain('projects:chats');
    });

    it('names the changed chat ids and serves a files subscription', async () => {
        const controller = new AbortController();
        const { events: seen, done } = collect(client(EventService).watch({
            subscriptions: [
                { id: 'chats', target: { case: 'changes', value: { topics: ['chats'] } } },
                { id: 'files', target: { case: 'files', value: { repoId: 'repo-1' } } },
            ],
        }, { signal: controller.signal }), controller, e => e.sub === 'chats' && e.case === 'changed');
        await expect.poll(() => seen.filter(e => e.case === 'synced').map(e => e.sub).sort()).toEqual(['chats', 'files']);
        await client(ChatService).updateChat({ chat: { id: 'chat-global-1', title: 'Named' }, updateMask: { paths: ['title'] } });
        await done;
        expect(seen.find(e => e.case === 'changed')).toMatchObject({ sub: 'chats', value: { topic: 'chats', ids: ['chat-global-1'] } });
    });

    it('ends a failed subscription with its code and keeps the others going', async () => {
        const controller = new AbortController();
        const { events: seen, done } = collect(client(EventService).watch({
            subscriptions: [
                { id: 'missing', target: { case: 'chat', value: { chatId: 'no-such-chat' } } },
                { id: 'list', target: { case: 'chats', value: {} } },
            ],
        }, { signal: controller.signal }), controller, e => e.case === 'synced');
        await done;
        expect(seen.find(e => e.sub === 'missing')).toMatchObject({ case: 'ended', value: { code: 'not_found' } });
        expect(seen.at(-1)).toMatchObject({ sub: 'list', case: 'synced' });
    });

    it('rejects a request without subscriptions, without ids or with duplicate ids', async () => {
        const events = client(EventService);
        const first = async (subscriptions: Parameters<typeof events.watch>[0]['subscriptions']) => {
            for await (const _ of events.watch({ subscriptions })) { return; }
        };
        await expect(first([])).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(first([{ id: '', target: { case: 'chats', value: {} } }])).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(first([
            { id: 'a', target: { case: 'chats', value: {} } },
            { id: 'a', target: { case: 'projects', value: {} } },
        ])).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});

describe('createEventService', () => {
    const context = (signal: AbortSignal) => createHandlerContext({
        service: EventService, method: EventService.method.watch, protocolName: 'test', requestMethod: 'POST', requestSignal: signal,
    });

    it('ends subscriptions a server has no source for as unimplemented, then closes', async () => {
        const service = createEventService({});
        const out: { sub?: string; case?: string; code?: string }[] = [];
        const req = create(WatchRequestSchema, { subscriptions: [{ id: 'm', target: { case: 'messages', value: {} } }] });
        for await (const res of service.watch(req, context(new AbortController().signal))) {
            const event = res.event as { case?: string; value?: { code?: string } } | undefined;
            out.push({ sub: res.subscriptionId, case: event?.case, code: event?.value?.code });
        }
        expect(out).toEqual([{ sub: undefined, case: 'heartbeat', code: undefined }, { sub: 'm', case: 'ended', code: 'unimplemented' }]);
    });

    it('sends a stream heartbeat while subscriptions are quiet, and stops the sources on abort', async () => {
        let sourceAborted = false;
        const service = createEventService({
            heartbeatMs: 20,
            async *watchProjects(_req, ctx) {
                yield { event: { case: 'synced', value: true } };
                // A per-source heartbeat is dropped; the stream sends its own.
                yield { event: { case: 'heartbeat', value: true } };
                await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve()));
                sourceAborted = true;
            },
        });
        const controller = new AbortController();
        const req = create(WatchRequestSchema, { subscriptions: [{ id: 'p', target: { case: 'projects', value: {} } }] });
        const cases: string[] = [];
        for await (const res of service.watch(req, context(controller.signal))) {
            cases.push(`${res.subscriptionId ?? ''}:${(res.event as { case?: string }).case}`);
            if (cases.length === 3) {controller.abort();}
        }
        expect(cases).toEqual([':heartbeat', 'p:synced', ':heartbeat']);
        await expect.poll(() => sourceAborted).toBe(true);
    });
});
