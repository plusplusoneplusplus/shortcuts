import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConnectRouter, ConnectError, Code } from '@connectrpc/connect';
import type { DescService } from '@bufbuild/protobuf';
import { CompareBase,
    API_VERSION, ChatKind, ChatService, ChatState, ProjectService, ServerService, createCocClient, createCocTransport,
    EventService, type SubscriptionSchema, type WatchResponse,
} from '../src';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { ChecksState, DocumentKind, FileService, RootKind, recordDocumentId, PairingMode, PullRequestState, AutomationRunStatus, AutomationService, AutomationState, decodePairingQr } from '../src';
import { ChangeStage, FileStatus, GitService } from '../src';
import { AutoMergeState, CheckState, PullRequestFilter, PullRequestService, ReviewEvent, ReviewThreadKind, ReviewVote } from '../src';
import { WorkItemService, WorkItemStatus, WorkItemType } from '../src';
import { CommandKind, ExtensionKind, ExtensionService, ExtensionSetting } from '../src';
import { InstallAction, SkillOrigin } from '../src';
import { ChatMode, CompactionPhase, CompactionSource, DeliveryMode, Role, RunLocationKind } from '../src';
import { SandboxCapacityState, SandboxPullRequestOutcome, SandboxService, SandboxState, ThreadMoveState } from '../src';
import { RemoteServerAction, RemoteServerKind, RemoteServerStatus } from '../src';
import { SettingScopeKind, SettingService, SettingSource } from '../src';
import { CheckoutState, ContextKind } from '../src';
import { CommentService, CommentView, decodeCommentId } from '../src';
import { fromJson, toJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { createMockServices, startMockCocServer, type MockCocServer } from '../src/mock';

/** Every service the generated code declares, found by scanning src/gen. */
async function generatedServices(): Promise<DescService[]> {
    const dir = path.join(__dirname, '../src/gen/coc/v1');
    const services: DescService[] = [];
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('_pb.ts'))) {
        const mod = await import(path.join(dir, file)) as Record<string, unknown>;
        for (const value of Object.values(mod)) {
            if (value && typeof value === 'object' && (value as DescService).kind === 'service') {services.push(value as DescService);}
        }
    }
    return services;
}


/** One EventService.Watch subscription as a stream; stream heartbeats come through as `heartbeat` events. */
async function* watchOne(baseUrl: string, target: MessageInitShape<typeof SubscriptionSchema>['target'], signal: AbortSignal): AsyncGenerator<{ event: WatchResponse['event'] }> {
    const events = createCocClient(EventService, createCocTransport({ baseUrl }));
    for await (const res of events.watch({ subscriptions: [{ id: 's', target }] }, { signal })) {
        yield { event: res.event };
    }
}

describe('mock services cover the protos', () => {
    it('registers a handler for every RPC of every generated service', async () => {
        const router = createConnectRouter();
        createMockServices().routes(router);
        const handled = new Set(router.handlers.map(h => `${h.service.typeName}/${h.method.name}`));
        const services = await generatedServices();
        expect(services.length).toBeGreaterThanOrEqual(4);
        const missing = services.flatMap(s => s.methods.map(m => `${s.typeName}/${m.name}`)).filter(name => !handled.has(name));
        expect(missing).toEqual([]);
    });

    it('answers every RPC with something other than Unimplemented', async () => {
        const server = await startMockCocServer({ port: 0, replyDelayMs: 0 });
        try {
            const transport = createCocTransport({ baseUrl: server.url });
            for (const service of await generatedServices()) {
                const c = createCocClient(service, transport) as unknown as Record<string, (req: object, opts: object) => unknown>;
                for (const method of service.methods) {
                    const controller = new AbortController();
                    let code: Code | undefined;
                    try {
                        const result = c[method.localName]({}, { signal: controller.signal });
                        if (method.methodKind === 'server_streaming') {
                            for await (const _ of result as AsyncIterable<unknown>) { controller.abort(); }
                        } else {
                            await result;
                        }
                    } catch (err) {
                        code = ConnectError.from(err).code;
                    }
                    expect(code, `${service.typeName}/${method.name}`).not.toBe(Code.Unimplemented);
                }
            }
        } finally {
            await server.close();
        }
    });
});

describe('mock CoC server', () => {
    let server: MockCocServer;
    const client = <T extends DescService>(service: T) => createCocClient(service, createCocTransport({ baseUrl: server.url }));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(() => server.close());

    it('reports its API version', async () => {
        const { server: info } = await client(ServerService).getServer({});
        expect(info?.apiVersion).toBe(API_VERSION);
        expect(info?.name).toBe('Mock CoC');
    });

    it('serves run locations and compaction markers', async () => {
        const chats = client(ChatService);
        const { chat: api } = await chats.getChat({ id: 'chat-coc-api' });
        expect(api?.runLocation).toMatchObject({ kind: RunLocationKind.SERVER_SANDBOX, machine: 'mock-server', branch: 'coc/move-api-to-protobuf', sandboxState: SandboxState.READY });
        expect(api?.compaction?.state).toBe('completed');
        const { chat: ci } = await chats.getChat({ id: 'chat-coc-ci' });
        expect(ci?.runLocation).toMatchObject({ kind: RunLocationKind.REMOTE_SANDBOX, machine: 'Mac', unreachable: true });
        const { chat: project } = await chats.getChat({ id: 'chat-coc-project' });
        expect(project?.runLocation?.kind).toBe(RunLocationKind.SERVER);
        const { messages } = await chats.listMessages({ chatId: 'chat-coc-api' });
        const compactions = messages.flatMap(m => m.parts).flatMap(p => p.kind.case === 'compaction' ? [p.kind.value] : []);
        expect(compactions.map(c => c.source)).toEqual([CompactionSource.COMMAND, CompactionSource.PROVIDER]);
        expect(compactions.every(c => c.phase === CompactionPhase.DONE)).toBe(true);
        // The TodoWrite message stays the thread's latest assistant message.
        expect(messages.filter(m => m.role === Role.ASSISTANT).at(-1)?.id).toBe('msg-api-1');
    });

    it('lists every RPC it serves, so clients detect features by name', async () => {
        const { server: info } = await client(ServerService).getServer({});
        expect(info?.methods).toContain('coc.v1.ChatService/ListChats');
        expect(info?.methods).toContain('coc.v1.ServerService/GetServer');
        expect(info?.methods).toEqual([...(info?.methods ?? [])].sort());
        // Every method of every generated service (the mock serves them all).
        const expected = (await generatedServices()).flatMap(s => s.methods.map(m => `${s.typeName}/${m.name}`));
        expect(new Set(info?.methods)).toEqual(new Set(expected));
    });

    it('updates only masked project fields and rejects unknown ones', async () => {
        const projects = client(ProjectService);
        const { project } = await projects.updateProject({ project: { id: 'proj-blog', name: 'Writing', color: 'red' }, updateMask: { paths: ['name'] } });
        expect(project?.name).toBe('Writing');
        expect(project?.color).toBe('green');
        await expect(projects.updateProject({ project: { id: 'proj-blog' }, updateMask: { paths: ['id'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('serves the project settings: repos to add, saved environments, auto-continue, where chats run', async () => {
        const projects = client(ProjectService);
        const { repos } = await projects.listRepos({});
        expect(repos.map(r => r.name)).toEqual(['blog', 'coc-ios', 'notes', 'shortcuts']);
        const { environments } = await projects.listSavedEnvironments({});
        expect(environments.map(e => e.name)).toEqual(['Node app']);
        const { project } = await projects.updateProject({
            project: { id: 'proj-blog', usageLimitAutoRetry: true, runServerId: 'server-devbox' },
            updateMask: { paths: ['usage_limit_auto_retry', 'run_server_id'] },
        });
        expect(project?.usageLimitAutoRetry).toBe(true);
        expect(project?.runServerId).toBe('server-devbox');
        await expect(projects.updateProject({ project: { id: 'proj-blog', runServerId: 'nope' }, updateMask: { paths: ['run_server_id'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('pairs a phone over SSH and over a Dev Tunnel by QR code, then lists and removes it', async () => {
        const devices = client(ServerService);
        const ssh = await devices.createPairing({ mode: PairingMode.SSH, sshHost: 'box.example.com' });
        const payload = decodePairingQr(ssh.qrText);
        expect(payload.connection.case).toBe('ssh');
        expect(payload.connection.value).toMatchObject({ host: 'box.example.com', port: 22, remotePort: 4100 });
        await expect(devices.createDevice({ pairingSecret: payload.pairingSecret, name: 'Phone', publicKey: 'nope' }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        const { device } = await devices.createDevice({ pairingSecret: payload.pairingSecret, name: 'Phone', publicKey: 'ecdsa-sha2-nistp256 AAAA phone' });
        await expect(devices.createDevice({ pairingSecret: payload.pairingSecret, name: 'Again', publicKey: 'ecdsa-sha2-nistp256 AAAA' }))
            .rejects.toMatchObject({ code: Code.PermissionDenied });

        const tunnel = decodePairingQr((await devices.createPairing({ mode: PairingMode.DEV_TUNNEL })).qrText);
        expect(tunnel.connection.case).toBe('tunnel');
        const registered = await devices.createDevice({ pairingSecret: tunnel.pairingSecret, name: 'Tablet' });
        expect(registered.tunnelToken).not.toBe('');
        const renewed = await devices.renewTunnelAccess({ deviceId: registered.device!.id, deviceSecret: registered.deviceSecret });
        expect(renewed.token).not.toBe(registered.tunnelToken);
        await expect(devices.renewTunnelAccess({ deviceId: registered.device!.id, deviceSecret: 'wrong' })).rejects.toMatchObject({ code: Code.PermissionDenied });

        expect((await devices.listDevices({})).devices.map(d => [d.name, d.mode])).toEqual([['Phone', PairingMode.SSH], ['Tablet', PairingMode.DEV_TUNNEL]]);
        await devices.deleteDevice({ id: device!.id });
        expect((await devices.listDevices({})).devices.map(d => d.name)).toEqual(['Tablet']);
    });

    it('reads the HTML artifact a chat links as artifact://art-kyoto by its bare record id', async () => {
        const files = client(FileService);
        const root = (chat = '') => ({ kind: RootKind.ARTIFACTS, name: chat });
        const { messages } = await client(ChatService).listMessages({ chatId: 'chat-global-1' });
        const text = messages.flatMap(m => m.parts).map(p => p.kind.case === 'text' ? p.kind.value : '').join('\n');
        expect(text).toContain('(artifact://art-kyoto)');
        const byChat = await files.getFile({ root: root('chat-global-1'), path: 'art-kyoto' });
        expect(byChat.file).toMatchObject({ path: recordDocumentId('global-workspace-00', 'art-kyoto'), name: 'Kyoto plan', document: { format: 'html', chatId: 'chat-global-1' } });
        expect(byChat.content).toContain('<h1>Kyoto in 4 days</h1>');
        expect((await files.getFile({ root: root(), path: 'art-kyoto' })).file?.path).toBe(byChat.file?.path);
        expect((await files.listFiles({ root: root(), path: 'art-kyoto', versions: true })).files.map(f => f.revision)).toEqual(['1']);
        await expect(files.getFile({ root: root('chat-global-1'), path: 'art-nope' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('lists, reads, edits with a revision check, and creates artifacts', async () => {
        const files = client(FileService);
        const root = (id = '', chat = '') => ({ kind: RootKind.ARTIFACTS, id, name: chat });
        const listed = await files.listFiles({ root: root('proj-coc') });
        expect(listed.files.map(f => f.path)).toEqual(['doc-plan', 'doc-snippet', 'doc-page', 'doc-logo', 'doc-photo', 'doc-diagram']);
        expect((await files.listFiles({ root: root('', 'chat-coc-api') })).files).toHaveLength(2);
        expect((await files.listFiles({ root: root() })).files.map(f => f.path)).toEqual([recordDocumentId('global-workspace-00', 'art-kyoto'), 'doc-kyoto']);
        const { file, content } = await files.getFile({ root: root(), path: 'doc-plan' });
        expect(content).toContain('# iOS app plan');
        const content_ = { updateMask: { paths: ['content'] } };
        const updated = await files.updateFile({ root: root(), path: 'doc-plan', content: '# New', baseRevision: file!.revision, ...content_ });
        expect(updated.file?.revision).toBe('2');
        await expect(files.updateFile({ root: root(), path: 'doc-plan', content: '# Stale', baseRevision: '1', ...content_ })).rejects.toMatchObject({ code: Code.Aborted });
        await expect(files.updateFile({ root: root(), path: 'doc-photo', content: 'x', ...content_ })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        const renamed = await files.updateFile({ root: root(), path: 'doc-diagram', file: { name: 'Layers' }, updateMask: { paths: ['name'] } });
        expect(renamed.file).toMatchObject({ name: 'Layers', revision: '2' });
        expect((await files.getFile({ root: root(), path: 'doc-diagram' })).content).toBe('{"elements":[]}');
        expect((await files.listFiles({ root: root(), path: 'doc-plan', versions: true })).files.map(f => f.revision)).toEqual(['2']);
        await expect(files.runCanvas({ root: root(), path: 'doc-plan', op: { case: 'kusto', value: {} } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(files.runCanvas({ root: root(), path: 'doc-plan', op: { case: 'openExtension', value: {} } })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(files.runCanvas({ root: root('', 'chat-global-1'), op: { case: 'openExtension', value: {} } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const created = await files.createFile({ root: root('repo-shortcuts'), name: 'Todo', content: '# Todo' });
        expect(created.file).toMatchObject({ name: 'Todo', document: { kind: DocumentKind.ARTIFACT, repoId: 'repo-shortcuts' } });
        await expect(files.createFile({ root: root(), format: 'kusto' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('filters chats by project and kind and hides done ones by default', async () => {
        const chats = client(ChatService);
        const threads = await chats.listChats({ projectId: 'proj-coc', kinds: [ChatKind.THREAD] });
        expect(threads.chats.map(c => c.id)).not.toContain('chat-coc-old');
        expect(threads.chats.every(c => c.kind === ChatKind.THREAD)).toBe(true);
        const pinned = await chats.listChats({ pinnedOnly: true, includeDone: true });
        expect(pinned.chats.length).toBeGreaterThan(0);
        expect(pinned.chats.every(c => c.pinned && !c.projectId)).toBe(true);
        const global = await chats.listChats({});
        expect(global.chats[0].id).toBe('chat-global-1');
    });

    it('creates a chat, returns it, and streams the reply over WatchChat', async () => {
        const chats = client(ChatService);
        const created = await chats.createChat({ text: 'hello there', model: { provider: 'claude' } });
        expect(created.chat?.kind).toBe(ChatKind.CHAT);
        expect(created.message?.parts[0].kind).toEqual({ case: 'text', value: 'hello there' });

        // The reply finishes quickly with no delay; read it back.
        await expect.poll(async () => (await chats.getChat({ id: created.chat!.id })).chat?.state).toBe(ChatState.IDLE);
        const { messages } = await chats.listMessages({ chatId: created.chat!.id });
        expect(messages.map(m => m.parts[0].kind.value)).toEqual(['hello there', 'Mock reply to: hello there']);
        expect(messages[1].streaming).toBe(false);
    });

    it('streams part updates with stable ids while a reply is written', async () => {
        const slow = await startMockCocServer({ port: 0, replyDelayMs: 5 });
        try {
            const chats = createCocClient(ChatService, createCocTransport({ baseUrl: slow.url }));
            const controller = new AbortController();
            const seen: string[] = [];
            const wholeMessages = new Set<string>();
            const watching = (async () => {
                try {
                    for await (const res of watchOne(slow.url, { case: 'chat', value: { chatId: 'chat-global-1' } }, controller.signal)) {
                        if (res.event.case === 'message') {
                            wholeMessages.add(res.event.value.id);
                        }
                        if (res.event.case === 'part') {
                            expect(wholeMessages.has(res.event.value.messageId)).toBe(true);
                            expect(res.event.value.part?.id).toBe('p1');
                            seen.push(String(res.event.value.part?.kind.value));
                        }
                        if (res.event.case === 'message' && !res.event.value.streaming && res.event.value.role === 2) {controller.abort();}
                    }
                } catch (err) {
                    if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
                }
            })();
            await new Promise(resolve => setTimeout(resolve, 50));
            await chats.sendMessage({ chatId: 'chat-global-1', text: 'one two' });
            await watching;
            expect(seen.at(-1)).toBe('Mock reply to: one two');
            expect(seen.length).toBeGreaterThan(1);
        } finally {
            await slow.close();
        }
    });

    it('lists providers, models with their settings and saves enabled models, efforts and tiers', async () => {
        const ext = client(ExtensionService);
        const listed = await ext.listExtensions({ kinds: [ExtensionKind.PROVIDER], providerModels: true, providerQuota: true });
        expect(listed.extensions.map(e => [e.id, e.agentProvider?.available])).toEqual([['provider:claude', true], ['provider:copilot', true], ['provider:codex', false]]);
        expect(listed.defaultProvider).toBe('claude');
        expect(listed.extensions[1].agentProvider?.quota?.snapshots).toHaveLength(1);
        const models = async () => (await ext.getExtension({ id: 'provider:claude' })).extension!.agentProvider!;
        expect((await models()).models.map(m => [m.id, m.enabled])).toEqual([['sonnet', true], ['opus', true]]);
        const update = (agentProvider: object, paths: string[]) => ext.updateExtension({ extension: { id: 'provider:claude', agentProvider }, updateMask: { paths } });
        await update({ enabledModels: ['sonnet'] }, ['agent_provider.enabled_models']);
        expect((await models()).models.map(m => [m.id, m.enabled])).toEqual([['sonnet', true], ['opus', false]]);
        expect((await update({ modelEfforts: { opus: 'high' } }, ['agent_provider.model_efforts'])).extension?.agentProvider?.modelEfforts).toEqual({ opus: 'high' });
        expect((await update({ effortTiers: { low: { model: 'sonnet', effort: 'low' } } }, ['agent_provider.effort_tiers'])).extension?.agentProvider?.effortTiers.low)
            .toMatchObject({ model: 'sonnet', effort: 'low', source: 'config' });
        await expect(update({ effortTiers: { low: { model: 'nope' } } }, ['agent_provider.effort_tiers'])).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect((await ext.queryModel({ provider: 'claude', prompt: 'hi' })).response).toContain('hi');
        await expect(ext.getExtension({ id: 'provider:nope' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('sends at most once per idempotency key', async () => {
        const chats = client(ChatService);
        const a = await chats.sendMessage({ chatId: 'chat-global-2', text: 'retry me', idempotencyKey: 'k1' });
        const b = await chats.sendMessage({ chatId: 'chat-global-2', text: 'retry me', idempotencyKey: 'k1' });
        expect(b.message?.id).toBe(a.message?.id);
    });

    it('asks, follows up, lists and deletes side notes as ROLE_SIDE_NOTE messages', async () => {
        const chats = client(ChatService);
        const base = { chatId: 'chat-global-2', workspaceId: 'global-workspace-00' };
        const created = await chats.sendMessage({ ...base, text: '', sideNote: { turnIndex: 1, anchor: { selectedText: 'Daly formula' } } });
        const note = created.message!;
        expect(note.role).toBe(Role.SIDE_NOTE);
        expect(note.sideNote?.label).toBe('Daly formula');
        expect(created.chat).toBeUndefined();
        const reply = await chats.sendMessage({ ...base, text: 'why?', sideNote: { sideNoteId: note.id } });
        expect(reply.message?.sideNote?.turns.map(t => t.question)).toEqual([undefined, 'why?']);
        expect((await chats.listMessages({ ...base, sideNotesOnly: true })).messages.map(m => m.id)).toEqual([note.id]);
        await chats.deleteMessage({ ...base, messageId: note.id });
        expect((await chats.listMessages({ ...base, sideNotesOnly: true })).messages).toEqual([]);
        const quick = await chats.sendMessage({ workspaceId: 'ws', text: '', sideNote: { anchor: { selectedText: 'tensor' } } });
        expect(quick.message?.id).toBe('');
        expect(quick.message?.parts[0]?.kind.value).toContain('tensor');
        await expect(chats.sendMessage({ workspaceId: 'ws', text: '', sideNote: { anchor: { selectedText: 'a' } } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('answers a pending question and clears it', async () => {
        const chats = client(ChatService);
        const { chat } = await chats.answerQuestion({ chatId: 'chat-coc-icon', questionId: 'q-icon', answer: 'Monogram' });
        expect(chat?.pendingQuestion).toBeUndefined();
        await expect(chats.answerQuestion({ chatId: 'chat-coc-icon', questionId: 'q-icon', answer: 'Glyph' }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('WatchChats sends the full set, synced, then whole chats and deletions', async () => {
        const chats = client(ChatService);
        const controller = new AbortController();
        const events: WatchResponse['event'][] = [];
        const stream = watchOne(server.url, { case: 'chats', value: {} }, controller.signal);
        const reading = (async () => {
            try {
                for await (const res of stream) {
                    if (res.event.case === 'heartbeat') {continue;}
                    events.push(res.event);
                    if (res.event.case === 'removedChatId') {controller.abort();}
                }
            } catch (err) {
                if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;}
            }
        })();
        await expect.poll(() => events.some(e => e.case === 'synced')).toBe(true);
        await chats.updateChat({ chat: { id: 'chat-global-2', title: 'Renamed' }, updateMask: { paths: ['title'] } });
        await chats.deleteChat({ id: 'chat-global-2' });
        await reading;
        const syncedAt = events.findIndex(e => e.case === 'synced');
        expect(events.slice(0, syncedAt).every(e => e.case === 'chat')).toBe(true);
        const after = events.slice(syncedAt + 1);
        expect(after.some(e => e.case === 'chat' && e.value.title === 'Renamed')).toBe(true);
        expect(after.at(-1)).toEqual({ case: 'removedChatId', value: 'chat-global-2' });
    });

    it('lists chats across every project with all_projects', async () => {
        const { chats } = await client(ChatService).listChats({ allProjects: true, includeDone: true });
        const projects = new Set(chats.map(c => c.projectId));
        expect(projects).toEqual(new Set(['', 'proj-coc']));
    });

    it('creates a project with icon and color, and WatchProjects streams it', async () => {
        const projects = client(ProjectService);
        const controller = new AbortController();
        const seen: string[] = [];
        const reading = (async () => {
            try {
                for await (const res of watchOne(server.url, { case: 'projects', value: {} }, controller.signal)) {
                    if (res.event.case === 'heartbeat') {continue;}
                    seen.push(res.event.case === 'project' ? `project:${res.event.value.name}` : `${res.event.case}`);
                    if (res.event.case === 'removedProjectId') {
                        controller.abort();
                    }
                }
            } catch (err) {
                if (!(err instanceof ConnectError && err.code === Code.Canceled)) {
                    throw err;
                }
            }
        })();
        await expect.poll(() => seen.includes('synced')).toBe(true);
        const { project } = await projects.createProject({ name: 'Garden', icon: 'leaf', color: 'green' });
        expect(project).toMatchObject({ name: 'Garden', icon: 'leaf', color: 'green' });
        await projects.deleteProject({ id: project!.id });
        await reading;
        // Projects whose place in the order moved are sent again too.
        const after = seen.slice(seen.indexOf('synced') + 1);
        expect(after.filter(e => e === 'project:Garden' || e === 'removedProjectId')).toEqual(['project:Garden', 'removedProjectId']);
    });

    it('sends removals only for chats the stream sent, and heartbeats when idle', async () => {
        const quiet = await startMockCocServer({ port: 0, replyDelayMs: 0, heartbeatMs: 20 });
        try {
            const chats = createCocClient(ChatService, createCocTransport({ baseUrl: quiet.url }));
            const controller = new AbortController();
            const events: string[] = [];
            const reading = (async () => {
                try {
                    for await (const res of watchOne(quiet.url, { case: 'chats', value: { projectId: 'proj-blog' } }, controller.signal)) {
                        // The stream opens with a heartbeat; count the ones after synced.
                        if (res.event.case === 'heartbeat' && !events.includes('synced')) {continue;}
                        events.push(res.event.case ?? '');
                        if (res.event.case === 'heartbeat') {
                            controller.abort();
                        }
                    }
                } catch (err) {
                    if (!(err instanceof ConnectError && err.code === Code.Canceled)) {
                        throw err;
                    }
                }
            })();
            await expect.poll(() => events.includes('synced')).toBe(true);
            await chats.deleteChat({ id: 'chat-global-1' });
            await reading;
            expect(events).toEqual(['synced', 'heartbeat']);
        } finally {
            await quiet.close();
        }
    });

    it('has a thread whose latest assistant message carries a TodoWrite todo list', async () => {
        const { messages } = await client(ChatService).listMessages({ chatId: 'chat-coc-api' });
        const last = messages.filter(m => m.role === Role.ASSISTANT).at(-1)!;
        const call = last.parts.find(p => p.kind.case === 'toolCall')!.kind.value as { name: string; inputJson: string };
        expect(call.name).toBe('TodoWrite');
        expect(JSON.parse(call.inputJson).todos.map((t: { status: string }) => t.status)).toEqual(['completed', 'in_progress', 'pending']);
    });

    it('answers NotFound for unknown ids', async () => {
        await expect(client(ChatService).getChat({ id: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('searches chat titles and message text with highlighted snippets', async () => {
        const chats = client(ChatService);
        const byTitle = await chats.searchChats({ query: 'kyoto' });
        expect(byTitle.results[0]).toMatchObject({ chat: { id: 'chat-global-1' }, messageId: '', snippet: 'Plan a trip to Kyoto' });
        expect(byTitle.results[0].highlights).toMatchObject([{ start: 15, length: 5 }]);
        const byText = await chats.searchChats({ query: 'higashiyama' });
        expect(byText.results.map(r => [r.chat?.id, r.messageId])).toEqual([['chat-global-1', 'msg-5']]);
        expect((await chats.searchChats({ query: 'kyoto', projectId: 'proj-coc' })).results).toEqual([]);
        expect((await chats.searchChats({ query: '  ' })).results).toEqual([]);
    });

    it('serves pull request badges on chats', async () => {
        const { chat } = await client(ChatService).getChat({ id: 'chat-coc-ci' });
        expect(chat?.pullRequests.map(p => [p.number, p.state, p.checks])).toEqual([
            [1306, PullRequestState.OPEN, ChecksState.FAILING],
            [1300, PullRequestState.MERGED, ChecksState.UNSPECIFIED],
        ]);
    });

    it('lists, creates, updates, runs and deletes automations', async () => {
        const automations = client(AutomationService);
        expect((await automations.listAutomations({ projectId: 'proj-coc' })).automations.map(a => a.id)).toEqual(['auto-standup', 'auto-deps']);
        expect((await automations.listAutomations({ projectId: 'proj-coc', projectOnly: true })).automations).toEqual([]);
        expect((await automations.listAutomations({})).automations).toHaveLength(3);
        const off = await automations.updateAutomation({ automation: { id: 'auto-standup', state: AutomationState.PAUSED }, updateMask: { paths: ['state'] } });
        expect(off.automation).toMatchObject({ state: AutomationState.PAUSED });
        expect(off.automation?.nextRunAt).toBeUndefined();
        await expect(automations.updateAutomation({ automation: { id: 'auto-standup' }, updateMask: { paths: ['running'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const run = await automations.runAutomation({ id: 'auto-deps', text: 'now' });
        expect(run.run?.status).toBe(AutomationRunStatus.RUNNING);
        expect(run.automation).toMatchObject({ running: true });
        expect((await automations.listAutomationRuns({ id: 'auto-deps' })).runs[0].id).toBe(run.run?.id);
        await expect(automations.runAutomation({ id: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
        const made = (await automations.createAutomation({ repoId: 'repo-blog', automation: {
            name: 'Weekly post', triggers: [{ kind: { case: 'cron', value: { expression: '0 9 * * 1' } } }], action: { prompt: 'Draft a post' } } })).automation!;
        expect(made).toMatchObject({ repoId: 'repo-blog', state: AutomationState.ACTIVE });
        await expect(automations.createAutomation({ automation: { name: 'x', action: { prompt: 'y' } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const before = (await automations.listAutomations({})).automations.length;
        const refined = await automations.createAutomation({ repoId: 'repo-blog', validateOnly: true, refinePrompt: true, refineHint: 'Be short.', automation: { action: { prompt: '  draft   a post ' } } });
        expect(refined.automation?.action?.prompt).toBe('draft a post\n\nBe short.');
        await expect(automations.createAutomation({ repoId: 'repo-blog', refinePrompt: true, automation: { action: { prompt: 'x' } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect((await automations.createAutomation({ repoId: 'repo-blog', validateOnly: true, automation: { name: 'Dry', action: { prompt: 'y' } } })).automation?.name).toBe('Dry');
        expect((await automations.listAutomations({})).automations).toHaveLength(before);
        await automations.deleteAutomation({ id: made.id });
        await expect(automations.getAutomation({ id: made.id })).rejects.toMatchObject({ code: Code.NotFound });
    });
    it('filters chats by state for an inbox across projects', async () => {
        const chats = client(ChatService);
        const all = (await chats.listChats({ allProjects: true, includeDone: true })).chats;
        const wanted = [ChatState.NEEDS_YOU, ChatState.FAILED, ChatState.WORKING];
        const inbox = (await chats.listChats({ allProjects: true, includeDone: true, states: wanted })).chats;
        expect(inbox.length).toBeGreaterThan(0);
        expect(inbox.every(c => wanted.includes(c.state))).toBe(true);
        expect(inbox).toHaveLength(all.filter(c => wanted.includes(c.state)).length);
    });

    it('reports git status, diffs, history and branches, and commits staged changes', async () => {
        const git = client(GitService);
        const status = await git.getStatus({ repoId: 'repo-shortcuts' });
        expect(status.branch).toBe('main');
        expect(status.changes.map(c => [c.path, c.status, c.stage])).toEqual([
            ['README.md', FileStatus.MODIFIED, ChangeStage.STAGED],
            ['packages/coc/src/server/index.ts', FileStatus.MODIFIED, ChangeStage.UNSTAGED],
            ['notes.txt', FileStatus.UNTRACKED, ChangeStage.UNTRACKED],
        ]);
        const diff = await git.diff({ repoId: 'repo-shortcuts', path: 'packages/coc/src/server/index.ts', source: { case: 'stage', value: ChangeStage.UNSTAGED } });
        expect(diff.diff).toContain('+  const port = 4000;');
        const history = await git.listCommits({ repoId: 'repo-shortcuts', pageSize: 1 });
        expect(history.commits.map(c => c.subject)).toEqual(['coc-api: RepoService']);
        expect(history.nextPageToken).toBe('1');
        const sha = history.commits[0]!.sha;
        const detail = await git.getCommit({ repoId: 'repo-shortcuts', sha: sha.slice(0, 7) });
        expect(detail.files.length).toBeGreaterThan(0);
        const commitDiff = await git.diff({ repoId: 'repo-shortcuts', path: detail.files[0]!.path, source: { case: 'commitSha', value: sha } });
        expect(commitDiff.diff).toContain('API_VERSION');
        const compared = await git.compare({ repoId: 'repo-shortcuts' });
        const branchDiff = await git.diff({ repoId: 'repo-shortcuts', path: compared.files[0]!.path, source: { case: 'compare', value: CompareBase.DEFAULT_BRANCH } });
        expect(branchDiff.diff).toContain('+export const API_VERSION');
        expect((await git.listBranches({ repoId: 'repo-shortcuts' })).branches.every(b => !b.remote)).toBe(true);
        const made = await git.run({ repoId: 'repo-shortcuts', op: { case: 'commit', value: { message: 'Update README' } } });
        expect(made).toMatchObject({ success: true, fileCount: 1, commitMode: 'staged' });
        const after = await git.getStatus({ repoId: 'repo-shortcuts' });
        expect(after.changes.map(c => c.path)).toEqual(['packages/coc/src/server/index.ts', 'notes.txt']);
        expect(after.ahead).toBe(status.ahead + 1);
        expect((await git.listCommits({ repoId: 'repo-shortcuts' })).commits[0]?.sha).toBe(made.sha);
        await expect(git.run({ repoId: 'repo-shortcuts', op: { case: 'commit', value: { message: ' ' } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(git.run({ repoId: 'repo-shortcuts', op: { case: undefined } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('runs git on a repo\'s notes folder: status, history, checkpoints, restore, sync', async () => {
        const own = await startMockCocServer({ port: 0, replyDelayMs: 0 });
        const git = createCocClient(GitService, createCocTransport({ baseUrl: own.url }));
        const at = { repoId: 'repo-shortcuts', notes: true };
        try {
            const status = await git.getStatus(at);
            expect(status).toMatchObject({ uninitialized: false, branch: 'main' });
            expect(status.changes.map(c => c.path)).toEqual(['Journal/today.md']);
            expect((await git.diff(at)).files.map(f => f.path)).toEqual(['Journal/today.md']);
            const fileLog = await git.listCommits({ ...at, path: 'Journal/today.md' });
            expect(fileLog.commits.map(c => [c.subject, c.checkpoint])).toEqual([['Add the journal', false], ['[v] First draft', true]]);
            const draft = fileLog.commits[1]!.sha;
            expect((await git.diff({ ...at, sides: true, path: 'Journal/today.md', source: { case: 'commitSha', value: draft } })).head?.content).toBe('# Draft\n');
            const checkpoint = await git.run({ ...at, op: { case: 'commit', value: { message: '[v] Today', paths: ['Journal/today.md'] } } });
            expect(checkpoint).toMatchObject({ success: true, committed: true, message: '[v] Today' });
            await expect(git.run({ ...at, op: { case: 'commit', value: { message: '[v] Again', paths: ['Journal/today.md'] } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            expect((await git.run({ ...at, op: { case: 'restoreFile', value: { path: 'Journal/today.md', sha: draft } } })).mtimeMs).toBeGreaterThan(0);
            expect(await git.run({ ...at, op: { case: 'sync', value: {} } })).toMatchObject({ success: true, branch: 'main', committed: true, pushed: true });
            await git.run({ ...at, op: { case: 'deinit', value: {} } });
            expect((await git.getStatus(at)).uninitialized).toBe(true);
            await git.run({ ...at, op: { case: 'init', value: {} } });
            await expect(git.run({ ...at, op: { case: 'stage', value: { paths: ['x'] } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(git.run({ repoId: 'repo-shortcuts', op: { case: 'sync', value: {} } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        } finally {
            await own.close();
        }
    });

    it('runs git writes: stage, unstage, discard, branches, push, background pull', async () => {
        // Its own server: the test above already committed the staged README.
        const own = await startMockCocServer({ port: 0, replyDelayMs: 0 });
        const git = createCocClient(GitService, createCocTransport({ baseUrl: own.url }));
        const repoId = 'repo-shortcuts';
        try {
            const paths = (...p: string[]) => ({ paths: p });
            await git.run({ repoId, op: { case: 'stage', value: paths('packages/coc/src/server/index.ts') } });
            let status = await git.getStatus({ repoId });
            expect(status.changes.filter(c => c.stage === ChangeStage.STAGED).map(c => c.path)).toEqual(['README.md', 'packages/coc/src/server/index.ts']);
            await git.run({ repoId, op: { case: 'unstage', value: paths('README.md') } });
            await git.run({ repoId, op: { case: 'deleteUntracked', value: paths('notes.txt') } });
            status = await git.getStatus({ repoId });
            expect(status.changes.map(c => [c.path, c.stage])).toEqual([
                ['README.md', ChangeStage.UNSTAGED],
                ['packages/coc/src/server/index.ts', ChangeStage.STAGED],
            ]);
            await git.run({ repoId, op: { case: 'discard', value: paths('README.md') } });
            expect((await git.getStatus({ repoId })).changes).toHaveLength(1);

            expect((await git.run({ repoId, op: { case: 'branchCreate', value: { name: 'topic' } } })).success).toBe(true);
            expect((await git.run({ repoId, op: { case: 'branchCreate', value: { name: 'topic' } } })).success).toBe(false);
            await expect(git.run({ repoId, op: { case: 'branchSwitch', value: 'topic' } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect((await git.run({ repoId, op: { case: 'discardAll', value: {} } })).fileCount).toBe(1);
            await git.run({ repoId, op: { case: 'branchSwitch', value: 'topic' } });
            expect((await git.getStatus({ repoId })).branch).toBe('topic');
            await git.run({ repoId, op: { case: 'branchRename', value: { oldName: 'topic', newName: 'topic2' } } });
            expect((await git.listBranches({ repoId })).branches.find(b => b.current)?.name).toBe('topic2');
            expect((await git.run({ repoId, op: { case: 'branchDelete', value: { name: 'topic2' } } })).success).toBe(false);

            await git.run({ repoId, op: { case: 'push', value: {} } });
            expect((await git.getStatus({ repoId })).ahead).toBe(0);
            expect((await git.run({ repoId, op: { case: 'pull', value: { rebase: true } } })).jobId).not.toBe('');
        } finally {
            await own.close();
        }
    });

    it('opens every chat PR badge through GetPullRequest', async () => {
        const { chats } = await client(ChatService).listChats({ allProjects: true, includeDone: true });
        const badges = chats.flatMap(c => c.pullRequests);
        expect(badges.length).toBeGreaterThan(0);
        for (const badge of badges) {
            expect(badge.repoId, `badge ${badge.number}`).not.toBe('');
            const { pullRequest } = await client(PullRequestService).getPullRequest({ repoId: badge.repoId, number: badge.number });
            expect([pullRequest?.title, pullRequest?.state]).toEqual([badge.title, badge.state]);
        }
    });
    it('lists pull requests by filter and owner, and reads one with its checks, threads and diff', async () => {
        const prs = client(PullRequestService);
        const open = await prs.listPullRequests({ repoId: 'repo-shortcuts' });
        expect(open.pullRequests.map(p => p.number)).toEqual([1316, 1310, 1312, 1306]);
        expect(open.pullRequests[0]?.description).toBe('');
        expect((await prs.listPullRequests({ repoId: 'repo-shortcuts', mine: true, filter: PullRequestFilter.ALL })).pullRequests.map(p => p.number)).toEqual([1316, 1312, 1306, 1290, 1300]);
        expect((await prs.listPullRequests({ repoId: 'repo-shortcuts', query: 'windows' })).pullRequests.map(p => p.number)).toEqual([1310]);
        const detail = await prs.getPullRequest({ repoId: 'repo-shortcuts', number: 1316 });
        expect(detail.pullRequest?.description).toContain('Mock pull request');
        expect(detail.pullRequest?.reviewers[0]?.person?.login).toBe('other-dev');
        const checks = await prs.listPullRequestChecks({ repoId: 'repo-shortcuts', number: 1316 });
        expect(checks.checks.map(c => c.state)).toEqual([CheckState.SUCCESS, CheckState.RUNNING]);
        expect(checks.state).toBe(ChecksState.PENDING);
        expect((await prs.listReviewThreads({ repoId: 'repo-shortcuts', number: 1316 })).threads[0]?.path).toBe('packages/coc-api/src/index.ts');
        expect((await prs.listReviewers({ repoId: 'repo-shortcuts', number: 1316, refresh: true })).reviewers.map(r => [r.person?.login, r.required])).toEqual([['other-dev', true]]);
        expect((await prs.listPullRequestCommits({ repoId: 'repo-shortcuts', number: 1316 })).commits).toHaveLength(1);
        const commitSha = (await prs.listPullRequestCommits({ repoId: 'repo-shortcuts', number: 1316 })).commits[0]!.sha;
        expect((await prs.listCommitPullRequests({ repoId: 'repo-shortcuts', sha: commitSha })).pullRequests.map(p => p.number)).toContain(1316);
        expect((await prs.listCommitPullRequests({ repoId: 'repo-shortcuts', sha: 'f'.repeat(40) })).pullRequests).toEqual([]);
        expect((await prs.getPullRequestDiff({ repoId: 'repo-shortcuts', number: 1316 })).diff).toContain('API_VERSION = 6');
        await prs.setAutoMerge({ repoId: 'repo-shortcuts', number: 1316, enabled: true, mergeMethod: 'squash' });
        expect((await prs.getPullRequest({ repoId: 'repo-shortcuts', number: 1316 })).pullRequest?.autoMerge?.state).toBe(AutoMergeState.ARMED);
        await expect(prs.setAutoMerge({ repoId: 'repo-shortcuts', number: 1300, enabled: true })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(prs.getPullRequest({ repoId: 'repo-shortcuts', number: 9 })).rejects.toMatchObject({ code: Code.NotFound });
    });
    it('reviews, comments, resolves, reads a failed check log and merges a pull request', async () => {
        const prs = client(PullRequestService);
        const repoId = 'repo-shortcuts';
        const review = await prs.submitReview({
            repoId, number: 1316, event: ReviewEvent.REQUEST_CHANGES, body: 'Two things',
            comments: [{ position: { path: 'packages/coc-api/src/index.ts', endLine: 2 }, body: 'Why 6?' }],
        });
        expect(review.reviewId).not.toBe('');
        const reviewers = (await prs.listReviewers({ repoId, number: 1316 })).reviewers;
        expect(reviewers.find(r => r.person?.login === 'mock-user')?.vote).toBe(ReviewVote.REJECTED);
        await prs.submitReview({ repoId, number: 1316, event: ReviewEvent.APPROVE_WITH_SUGGESTIONS });
        const me = (await prs.listReviewers({ repoId, number: 1316 })).reviewers.find(r => r.person?.login === 'mock-user');
        expect(me?.vote).toBe(ReviewVote.APPROVED_WITH_SUGGESTIONS);
        const { reviewer } = await prs.updateReviewer({ repoId, number: 1316, reviewerId: me!.person!.id, required: true });
        expect(reviewer?.required).toBe(true);
        await expect(prs.updateReviewer({ repoId, number: 1316, reviewerId: 'nobody', required: true })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(prs.submitReview({ repoId, number: 1316, event: ReviewEvent.REQUEST_CHANGES })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(prs.submitReview({ repoId, number: 1316, event: ReviewEvent.COMMENT })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(prs.submitReview({ repoId, number: 1316, event: ReviewEvent.APPROVE, comments: [{ position: { path: 'a.ts', startLine: 5, endLine: 2 }, body: 'x' }] }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });

        // A general comment is a conversation comment: no replies, no resolving (GitHub's rules).
        const { thread: general } = await prs.createReviewComment({ repoId, number: 1316, body: 'General note' });
        expect([general?.path, general?.kind, general?.canReply, general?.canResolve]).toEqual(['', ReviewThreadKind.COMMENT, false, false]);
        await expect(prs.createReviewComment({ repoId, number: 1316, parentId: general!.id, body: 'x' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(prs.updateReviewThread({ repoId, number: 1316, thread: { id: general!.id, resolved: true }, updateMask: { paths: ['resolved'] } })).rejects.toMatchObject({ code: Code.FailedPrecondition });

        const { thread } = await prs.createReviewComment({ repoId, number: 1316, body: 'Line note', position: { path: 'packages/coc-api/src/index.ts', endLine: 1 } });
        expect([thread?.kind, thread?.canReply, thread?.canResolve]).toEqual([ReviewThreadKind.DISCUSSION, true, true]);
        const { comment } = await prs.createReviewComment({ repoId, number: 1316, parentId: thread!.id, body: 'Agreed' });
        expect(comment?.author?.login).toBe('mock-user');
        await prs.updateReviewThread({ repoId, number: 1316, thread: { id: thread!.id, resolved: true }, updateMask: { paths: ['resolved'] } });
        const threads = (await prs.listReviewThreads({ repoId, number: 1316 })).threads;
        expect(threads.find(t => t.id === thread!.id)?.comments.map(c => c.body)).toEqual(['Line note', 'Agreed']);
        expect(threads.find(t => t.id === thread!.id)?.resolved).toBe(true);
        // Azure DevOps states: won't fix counts as resolved, pending does not.
        await prs.updateReviewThread({ repoId, number: 1316, thread: { id: thread!.id, status: 'wont-fix' }, updateMask: { paths: ['status'] } });
        let after = (await prs.listReviewThreads({ repoId, number: 1316 })).threads.find(t => t.id === thread!.id);
        expect([after?.status, after?.resolved]).toEqual(['wont-fix', true]);
        await prs.updateReviewThread({ repoId, number: 1316, thread: { id: thread!.id, status: 'pending' }, updateMask: { paths: ['status'] } });
        after = (await prs.listReviewThreads({ repoId, number: 1316 })).threads.find(t => t.id === thread!.id);
        expect([after?.status, after?.resolved]).toEqual(['pending', false]);
        await expect(prs.updateReviewThread({ repoId, number: 1316, thread: { id: thread!.id, status: 'done' }, updateMask: { paths: ['status'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await prs.updateReviewThread({ repoId, number: 1316, thread: { id: thread!.id, resolved: true }, updateMask: { paths: ['resolved'] } });
        expect(threads.some(t => t.comments[0]?.body === 'Why 6?' && t.startLine === 2 && t.canReply)).toBe(true);
        // The review's body shows up as a review summary that takes no replies.
        expect(threads.filter(t => t.kind === ReviewThreadKind.REVIEW_SUMMARY).map(t => [t.comments[0]?.body, t.canReply])).toEqual([['Two things', false]]);
        await expect(prs.createReviewComment({ repoId, number: 1316, parentId: 'nope', body: 'x' })).rejects.toMatchObject({ code: Code.NotFound });

        const log = await prs.getCheckLog({ repoId, number: 1310, checkId: 'ck3', tailLines: 3 });
        expect(log.lines).toHaveLength(3);
        expect(log.lines.at(-1)).toContain('exit code 1');
        expect(log.totalLines).toBeGreaterThan(3);
        expect(log.step).toBe('Windows tests');
        await expect(prs.getCheckLog({ repoId, number: 1310, checkId: 'missing' })).rejects.toMatchObject({ code: Code.NotFound });

        await expect(prs.mergePullRequest({ repoId, number: 1300 })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(prs.mergePullRequest({ repoId, number: 1306, expectedHeadSha: 'stale' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        const merged = await prs.mergePullRequest({ repoId, number: 1306, mergeMethod: 'squash' });
        expect(merged.state).toBe(PullRequestState.MERGED);
        expect((await prs.getPullRequest({ repoId, number: 1306 })).pullRequest?.state).toBe(PullRequestState.MERGED);

        // PR 1312 carries the whole iOS review flow: description, mixed checks with a failed log, open and resolved threads.
        const rich = await prs.listPullRequestChecks({ repoId, number: 1312 });
        expect(rich.checks.map(c => c.state)).toEqual([CheckState.SUCCESS, CheckState.SUCCESS, CheckState.SUCCESS, CheckState.SKIPPED, CheckState.FAILURE]);
        expect(rich.state).toBe(ChecksState.FAILING);
        expect((await prs.getCheckLog({ repoId, number: 1312, checkId: 'ck12-windows' })).lines.at(-1)).toContain('exit code 1');
        const richThreads = (await prs.listReviewThreads({ repoId, number: 1312 })).threads;
        expect((await prs.listPullRequestChats({ repoId, number: 1312 })).chats.map(c => c.chatId)).toEqual(['chat-coc-api']);
        expect(richThreads.map(t => [t.kind, t.path.split('/').pop(), t.startLine, t.resolved, t.canReply])).toEqual([
            [ReviewThreadKind.DISCUSSION, 'schedules.ts', 3, true, true],
            [ReviewThreadKind.DISCUSSION, 'search.ts', 2, false, true],
            [ReviewThreadKind.DISCUSSION, 'search.ts', 13, false, true],
            [ReviewThreadKind.REVIEW_SUMMARY, '', 0, false, false],
            [ReviewThreadKind.COMMENT, '', 0, false, false],
        ]);
        expect((await prs.getPullRequest({ repoId, number: 1312 })).pullRequest?.viewerIsAuthor).toBe(true);
        expect((await prs.getPullRequest({ repoId, number: 1310 })).pullRequest?.viewerIsAuthor).toBe(false);
        expect((await prs.getPullRequest({ repoId, number: 1312 })).pullRequest?.description.split('\n').filter(l => l.startsWith('- '))).toHaveLength(5);
    });
    it('keeps pull request chats, review progress and recently opened pull requests, and serves file sides', async () => {
        const prs = client(PullRequestService);
        const repoId = 'repo-shortcuts';
        await prs.updatePullRequestChat({ repoId, number: 1316, chatId: 'chat-pr' });
        expect((await prs.listPullRequestChats({ repoId, chatId: 'chat-pr' })).chats.map(c => [c.number, c.chatId])).toEqual([[1316, 'chat-pr']]);
        expect((await prs.updatePullRequestChat({ repoId, number: 1316, archiveBoundChat: true })).archivedChatId).toBe('chat-pr');
        expect((await prs.listPullRequestChats({ repoId, number: 1316 })).chats).toEqual([]);

        const { progress: saved } = await prs.updateReviewProgress({ progress: { repoId, number: 1316, headSha: 'h1', reviewedFiles: ['a.ts'] } });
        expect(saved?.updatedAt).toBeDefined();
        expect((await prs.getReviewProgress({ repoId, number: 1316, headSha: 'h1' })).progress?.reviewedFiles).toEqual(['a.ts']);
        expect((await prs.getReviewProgress({ repoId, number: 1316, headSha: 'h2' })).progress?.reviewedFiles).toEqual([]);

        await prs.updateRecentPullRequests({ repoId, change: { case: 'add', value: { number: 1310, title: 'Older' } } });
        await prs.updateRecentPullRequests({ repoId, change: { case: 'add', value: { number: 1316, title: 'Newest' } } });
        expect((await prs.listRecentPullRequests({ repoId })).pullRequests.map(p => p.number)).toEqual([1316, 1310]);
        expect((await prs.updateRecentPullRequests({ repoId, change: { case: 'remove', value: 1316 } })).pullRequests.map(p => p.number)).toEqual([1310]);

        const path = 'packages/coc-api/src/index.ts';
        const { sides } = await prs.getPullRequestDiff({ repoId, number: 1316, path, sides: true });
        expect(sides?.path).toBe(path);
        expect(sides?.head?.content).toContain('API_VERSION = 6');
        expect(sides?.base?.content).toContain('API_VERSION = 5');

        // PR 1312 carries one file of each kind for Changes views.
        const whole = (await prs.getPullRequestDiff({ repoId, number: 1312 })).diff;
        // Every hunk header counts the lines that follow it (up to the next file).
        for (const hunk of whole.split(/^(?=@@ )/m).slice(1)) {
            const [header, ...rest] = hunk.split('\n');
            const [, oldCount, newCount] = /^@@ -\d+,(\d+) \+\d+,(\d+) @@/.exec(header)!;
            const end = rest.findIndex(l => l.startsWith('diff --git '));
            const body = (end < 0 ? rest : rest.slice(0, end)).filter(l => /^[-+ ]/.test(l));
            expect([body.filter(l => !l.startsWith('+')).length, body.filter(l => !l.startsWith('-')).length]).toEqual([Number(oldCount), Number(newCount)]);
        }
        for (const marker of ['new file mode', 'deleted file mode', 'rename from packages/coc-api/src/badges.ts', 'Binary files /dev/null and b/docs/images/schedules.png differ', '+        return { text: text.slice(0, SNIPPET_LENGTH), highlights: [] };']) {
            expect(whole).toContain(marker);
        }
        expect((await prs.getPullRequestDiff({ repoId, number: 1312, path: 'packages/coc-api/src/pr-badges.ts' })).diff).toContain('rename to packages/coc-api/src/pr-badges.ts');
        const added = (await prs.getPullRequestDiff({ repoId, number: 1312, path: 'packages/coc-api/src/schedules.ts', sides: true })).sides;
        expect([added?.base?.exists, added?.head?.exists]).toEqual([false, true]);
        expect(added?.head?.content).toContain('export function nextRun');
        const deleted = (await prs.getPullRequestDiff({ repoId, number: 1312, path: 'packages/coc-api/src/legacy-badges.ts', sides: true })).sides;
        expect([deleted?.base?.exists, deleted?.head?.exists]).toEqual([true, false]);
        const image = (await prs.getPullRequestDiff({ repoId, number: 1312, path: 'docs/images/schedules.png', sides: true })).sides;
        expect(image).toMatchObject({ binary: true, base: { content: '' }, head: { content: '' } });
    });
    it('serves only the My Work lists on WorkItemService', async () => {
        const items = client(WorkItemService);
        await expect(items.listWorkItems({ repoId: 'repo-shortcuts' })).rejects.toMatchObject({ code: Code.NotFound });
        const all = await items.listWorkItems({ repoId: 'my_work' });
        expect(all.workItems.map(w => w.title)).toEqual(['Review the iOS release notes', 'Reply about the API freeze', 'Update the status page']);
        expect((await items.listWorkItems({ repoId: 'my_work', statuses: [WorkItemStatus.DONE] })).workItems.map(w => w.id)).toEqual(['mw-3']);
        const made = (await items.createWorkItem({ repoId: 'my_work', title: 'Call the bank', person: '' })).workItem!;
        expect(made).toMatchObject({ type: WorkItemType.TASK, status: WorkItemStatus.CREATED, title: 'Call the bank' });
        await items.updateWorkItem({ repoId: 'my_work', workItem: { id: made.id, status: WorkItemStatus.DONE }, updateMask: { paths: ['status'] } });
        expect((await items.getWorkItem({ repoId: 'my_work', id: made.id })).workItem?.status).toBe(WorkItemStatus.DONE);
        await expect(items.updateWorkItem({ repoId: 'my_work', workItem: { id: made.id }, updateMask: { paths: ['tags'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect((await items.updateWorkItem({ repoId: 'my_work', workItem: { archived: true }, updateMask: { paths: ['archived'] } })).archivedCount).toBe(2);
    });
    it('lists global and repo skills as extensions, reads one, toggles, installs and deletes', async () => {
        const ext = client(ExtensionService);
        const list = async (repoId: string, available = false) =>
            (await ext.listExtensions({ kinds: [ExtensionKind.SKILL], repoId, available })).extensions;
        expect((await list('')).map(s => s.name)).toEqual(['draft', 'terse-replies']);
        const repo = await list('repo-shortcuts');
        expect(repo.map(s => [s.id, s.origin, s.body])).toEqual([['skill:impl', SkillOrigin.REPO, ''], ['skill:draft', SkillOrigin.GLOBAL, ''], ['skill:terse-replies', SkillOrigin.GLOBAL, '']]);
        const impl = await ext.getExtension({ id: 'skill:impl', repoId: 'repo-shortcuts', filePath: 'references/api.md' });
        expect(impl.extension?.body).toContain('Add tests');
        expect(impl.fileContent).toContain('# API');
        const off = { id: 'skill:draft', globalSetting: ExtensionSetting.OFF };
        await ext.updateExtension({ extension: off, updateMask: { paths: ['global_setting'] } });
        expect((await ext.getExtension({ id: 'skill:draft', repoId: 'repo-shortcuts' })).extension?.enabled).toBe(false);
        await ext.updateExtension({ extension: { ...off, globalSetting: ExtensionSetting.ON }, updateMask: { paths: ['global_setting'] } });
        // Bundled skills not installed show as available; a dry run lists them, an install adds them.
        expect((await list('', true)).filter(s => !s.installed).map(s => s.name)).toEqual(['code-review']);
        const found = await ext.installExtension({ kind: ExtensionKind.SKILL, source: 'bundled', repoId: 'repo-shortcuts', dryRun: true });
        expect(found.extensions.map(s => [s.name, s.installed])).toEqual([['code-review', false], ['terse-replies', false]]);
        const installed = await ext.installExtension({ kind: ExtensionKind.SKILL, source: 'bundled', repoId: 'repo-shortcuts', names: ['code-review'] });
        expect(installed.results.map(r => [r.name, r.action])).toEqual([['code-review', InstallAction.INSTALLED]]);
        await ext.deleteExtension({ id: 'skill:impl', repoId: 'repo-shortcuts' });
        await expect(ext.getExtension({ id: 'skill:impl', repoId: 'repo-shortcuts' })).rejects.toMatchObject({ code: Code.NotFound });
        // Skill folders: add a repo extra folder, then remove it.
        await ext.installExtension({ kind: ExtensionKind.SKILL_FOLDER, source: 'docs/skills', repoId: 'repo-shortcuts' });
        const folders = (await ext.listExtensions({ kinds: [ExtensionKind.SKILL_FOLDER], repoId: 'repo-shortcuts' })).extensions;
        expect(folders.map(f => [f.path, f.origin])).toEqual([['.github/skills', SkillOrigin.REPO], ['docs/skills', SkillOrigin.EXTRA_FOLDER], ['~/.coc/skills', SkillOrigin.GLOBAL]]);
        await ext.deleteExtension({ id: 'skill-folder:docs/skills', repoId: 'repo-shortcuts' });
        await ext.updateExtension({ extension: { autoDetect: ExtensionSetting.OFF }, updateMask: { paths: ['auto_detect'] } });
        expect((await ext.listExtensions({ kinds: [ExtensionKind.SKILL_FOLDER] })).autoDetect).toBe(false);
    });
    it('lists a repo\'s MCP servers, sets its policy, adds, edits, moves and deletes one', async () => {
        const ext = client(ExtensionService);
        const repoId = 'repo-shortcuts';
        const list = (discoverTools = false) => ext.listExtensions({ kinds: [ExtensionKind.MCP_SERVER], repoId, discoverTools });
        await expect(ext.listExtensions({ kinds: [ExtensionKind.MCP_SERVER] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const first = await list(true);
        expect(first.extensions.map(s => [s.name, s.mcp?.source, s.enabled])).toEqual([['github', 'global', true], ['playwright', 'workspace', true]]);
        expect(first.extensions[0].mcp?.tools.map(t => t.name)).toEqual(['github_search']);
        expect(first.mcpSources.map(s => s.scope)).toEqual(['global', 'workspace']);
        await ext.updateExtension({
            extension: { kind: ExtensionKind.MCP_SERVER, mcpPolicy: { serversRestricted: true, enabledServers: ['github'] } },
            updateMask: { paths: ['mcp_policy.enabled_servers'] }, repoId,
        });
        expect((await list()).extensions.map(s => [s.name, s.enabled])).toEqual([['github', true], ['playwright', false]]);
        await ext.installExtension({ kind: ExtensionKind.MCP_SERVER, repoId, extension: { name: 'docs', mcp: { transport: 'stdio', command: 'docs-mcp', env: { TOKEN: 'x' } } } });
        await expect(ext.installExtension({ kind: ExtensionKind.MCP_SERVER, repoId, extension: { name: 'docs', mcp: { transport: 'stdio', command: 'x' } } }))
            .rejects.toMatchObject({ code: Code.AlreadyExists });
        const edited = await ext.updateExtension({
            extension: { id: 'mcp:docs', description: 'Docs', mcp: { args: ['--fast'], source: 'global' } },
            updateMask: { paths: ['description', 'mcp.args', 'mcp.source'] }, repoId,
        });
        expect(edited.extension).toMatchObject({ description: 'Docs', mcp: { args: ['--fast'], source: 'global', envKeys: ['TOKEN'] } });
        await ext.deleteExtension({ id: 'mcp:docs', repoId });
        await expect(ext.getExtension({ id: 'mcp:docs', repoId })).rejects.toMatchObject({ code: Code.NotFound });
    });
    it('moves a thread to another computer until it is cancelled', async () => {
        const sbx = client(SandboxService);
        const projectId = 'project-coc';
        const { thread } = await sbx.createSandboxThread({ projectId, content: 'Go' });
        const files = (await sbx.listThreadLocalFiles({ projectId, threadId: thread!.id })).files;
        expect(files.map(f => [f.path, f.tooBig])).toEqual([['app/.env', false], ['app/data.db', true]]);
        const { move } = await sbx.createThreadMove({ projectId, threadId: thread!.id, serverId: 'server-mac' });
        expect(await sbx.listThreadMoves({ projectId })).toMatchObject({ enabled: true, moves: [{ sandboxId: thread!.sandboxId, serverId: 'server-mac', state: ThreadMoveState.PREPARING }] });
        await sbx.deleteThreadMove({ projectId, id: move!.id });
        expect((await sbx.listThreadMoves({ projectId })).moves).toEqual([]);
    });

    it('lists sandboxes, restores, adds a repo, opens PRs and deletes', async () => {
        const sbx = client(SandboxService);
        expect((await sbx.listSandboxes({})).sandboxes.map(s => s.id)).toEqual(['sbx-1', 'sbx-2']);
        expect(await sbx.getSandboxCapacity({})).toMatchObject({ state: SandboxCapacityState.OK, max: 4, active: 1, parked: 1 });
        const restore = () => sbx.updateSandbox({ sandbox: { id: 'sbx-2', state: SandboxState.READY }, updateMask: { paths: ['state'] } });
        expect((await restore()).sandbox?.state).toBe(SandboxState.READY);
        await expect(restore()).rejects.toMatchObject({ code: Code.FailedPrecondition });
        expect((await sbx.updateSandbox({ sandbox: { id: 'sbx-2', repos: ['coc-ios', 'shortcuts'] }, updateMask: { paths: ['repos'] } })).sandbox?.repos).toEqual(['coc-ios', 'shortcuts']);
        const prs = await sbx.createSandboxPullRequests({ id: 'sbx-2' });
        expect(prs.results.map(r => [r.repo, r.outcome])).toEqual([['coc-ios', SandboxPullRequestOutcome.EXISTING], ['shortcuts', SandboxPullRequestOutcome.CREATED]]);
        await expect(sbx.deleteSandbox({ id: 'sbx-1' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await sbx.deleteSandbox({ id: 'sbx-1', force: true });
        expect((await sbx.listSandboxes({})).sandboxes.map(s => s.id)).toEqual(['sbx-2']);
    });
    it('adds, tests, reconnects, updates and removes remote servers', async () => {
        const rs = client(ServerService);
        expect((await rs.listRemoteServers({})).servers.map(s => s.label)).toEqual(['Mac', 'Cloud VM']);
        expect((await rs.createRemoteServer({ kind: RemoteServerKind.URL, address: 'http://offline:4000', validateOnly: true })).health).toMatchObject({ online: false });
        expect((await rs.listRemoteServers({})).servers).toHaveLength(2);
        await expect(rs.createRemoteServer({ kind: RemoteServerKind.SSH, address: 'box' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const added = (await rs.createRemoteServer({ kind: RemoteServerKind.SSH, label: 'Box', address: 'box', localPort: 4100 })).server!;
        const on = (await rs.runRemoteServer({ id: added.id, action: RemoteServerAction.RECONNECT })).server!;
        expect(on).toMatchObject({ status: RemoteServerStatus.ONLINE, effectiveUrl: 'http://127.0.0.1:4100' });
        expect((await rs.runRemoteServer({ id: added.id, action: RemoteServerAction.RESTART })).message).not.toBe('');
        expect((await rs.runRemoteServer({ id: added.id, action: RemoteServerAction.RECONNECT })).server?.status).toBe(RemoteServerStatus.ONLINE);
        const health = (await rs.getRemoteServer({ id: added.id })).health!;
        expect(health).toMatchObject({ serverId: added.id, online: true, version: '1.2.0' });
        expect(health.uptimeSeconds).toBeGreaterThan(0n);
        expect(added.addedAt).toBeDefined();
        const renamed = await rs.updateRemoteServer({ server: { id: added.id, label: 'Big box' }, updateMask: { paths: ['label'] } });
        expect(renamed.server).toMatchObject({ label: 'Big box', address: 'box' });
        await rs.deleteRemoteServer({ id: added.id });
        await expect(rs.runRemoteServer({ id: added.id, action: RemoteServerAction.RECONNECT })).rejects.toMatchObject({ code: Code.NotFound });
    });
    it('reads and writes settings at every scope', async () => {
        const settings = client(SettingService);
        const v = (json: Parameters<typeof fromJson<typeof ValueSchema>>[1]) => fromJson(ValueSchema, json);
        const json = (m: { [k: string]: Parameters<typeof toJson<typeof ValueSchema>>[1] }) => Object.fromEntries(Object.entries(m).map(([k, x]) => [k, toJson(ValueSchema, x)]));
        const server = { kind: SettingScopeKind.SERVER };
        const before = await settings.getSettings({ scope: server, keys: ['theme', 'serve.port'] });
        expect(json(before.values)).toEqual({ theme: 'dark', 'serve.port': 4000 });
        expect(before.sources.theme).toBe(SettingSource.FILE);
        await expect(settings.updateSettings({ scope: server, values: { theme: v('neon') } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(settings.updateSettings({ scope: server, values: { nope: v(1) } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const done = await settings.updateSettings({ scope: server, values: { theme: v('light'), 'serve.port': v(4100) } });
        expect(done.restartRequired).toBe(true);
        expect(done.revision).toBe(before.revision + 1n);
        expect(toJson(ValueSchema, done.values.serve!)).toEqual({ port: 4100 });
        await expect(settings.updateSettings({ scope: server, removeKeys: ['theme'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await settings.updateSettings({ scope: server, values: { defaultModel: v('gpt-5') } });
        const cleared = await settings.updateSettings({ scope: server, removeKeys: ['defaultModel'] });
        expect([toJson(ValueSchema, cleared.values.defaultModel!), cleared.sources.defaultModel]).toEqual([null, SettingSource.DEFAULT]);

        const user = { kind: SettingScopeKind.USER };
        await settings.updateSettings({ scope: user, values: { theme: v('dark'), recentSkills: v(['a']) } });
        const prefs = await settings.updateSettings({ scope: user, values: { theme: v('light') }, removeKeys: ['recentSkills'] });
        expect(json(prefs.values)).toEqual({ theme: 'light' });
        const ws = { kind: SettingScopeKind.WORKSPACE, id: 'repo-1' };
        await settings.updateSettings({ scope: ws, values: { filesViewMode: v('tree') } });
        expect(json((await settings.getSettings({ scope: ws })).values)).toEqual({ filesViewMode: 'tree' });
        expect(json((await settings.getSettings({ scope: { kind: SettingScopeKind.WORKSPACE, id: 'repo-2' } })).values)).toEqual({});
        await expect(settings.getSettings({ scope: { kind: SettingScopeKind.WORKSPACE } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(settings.getSettings({ scope: { kind: SettingScopeKind.CHAT, id: 'c' } })).rejects.toMatchObject({ code: Code.Unimplemented });
    });
    it('serves typed setting keys: credentials, approved sites, account rules and bindings', async () => {
        const settings = client(SettingService);
        const v = (json: Parameters<typeof fromJson<typeof ValueSchema>>[1]) => fromJson(ValueSchema, json);
        const json = (m: { [k: string]: Parameters<typeof toJson<typeof ValueSchema>>[1] }) => Object.fromEntries(Object.entries(m).map(([k, x]) => [k, toJson(ValueSchema, x)]));
        const server = { kind: SettingScopeKind.SERVER };
        const saved = await settings.updateSettings({ scope: server, values: { 'integrations.tavilyApiKey': v('tvly-x'), 'browser.approvedSites': v(['github.com', 'https://Example.com/page']) } });
        expect(json(saved.values)).toMatchObject({ 'browser.approvedSites': ['example.com', 'github.com'] });
        expect(saved.values['integrations.tavilyApiKey']).toBeUndefined();
        expect(json((await settings.getSettings({ scope: server, keys: ['integrations.hasTavilyApiKey', 'integrations.tavilyApiKey'] })).values))
            .toEqual({ 'integrations.hasTavilyApiKey': true });
        await expect(settings.updateSettings({ scope: server, values: { 'browser.approvedSites': v(['ftp://x']) } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(settings.updateSettings({ scope: server, values: { 'integrations.hasTavilyApiKey': v(false) } })).rejects.toMatchObject({ code: Code.InvalidArgument });

        await settings.updateSettings({ scope: server, values: { 'accounts.rules': v([{ pattern: 'github.com/acme/*', login: 'octocat' }]) } });
        await settings.updateSettings({ scope: { kind: SettingScopeKind.PROJECT, id: 'p1' }, values: { 'accounts.bindings.github.com': v('octocat') } });
        const listed = await settings.listAccounts({});
        expect(listed.rules).toMatchObject([{ pattern: 'github.com/acme/*', login: 'octocat' }]);
        expect(listed.bindings).toMatchObject([{ key: 'p1', host: 'github.com', login: 'octocat' }]);
        await settings.updateSettings({ scope: { kind: SettingScopeKind.PROJECT, id: 'p1' }, removeKeys: ['accounts.bindings.github.com'] });
        expect((await settings.listAccounts({})).bindings).toEqual([]);

        const { account } = await settings.createAccount({ source: { case: 'githubToken', value: { token: 't', host: '' } } });
        expect((await settings.updateAccount({ account: { id: account!.id, isDefault: true }, updateMask: { paths: ['is_default'] } })).account?.isDefault).toBe(true);
        await expect(settings.updateAccount({ account: { id: 'nope', isDefault: true }, updateMask: { paths: ['is_default'] } })).rejects.toMatchObject({ code: Code.NotFound });
    });
    it('restarts', async () => {
        const admin = client(ServerService);
        await admin.restartServer({});
        const { server: info } = await admin.getServer({ readMask: { paths: ['data_stats'] } });
        expect(info?.dataStats).toMatchObject({ backend: 'sqlite' });
        expect((await admin.getServer({})).server?.dataStats).toBeUndefined();
    });
});

describe('mock CoC server: chat parity features', () => {
    let server: MockCocServer;
    const chats = () => createCocClient(ChatService, createCocTransport({ baseUrl: server.url }));
    const text = (m: { parts: { kind: { case?: string; value?: unknown } }[] }) => m.parts.map(p => p.kind.case === 'text' ? p.kind.value : '').join('');
    const idle = async (id: string) => expect.poll(async () => (await chats().getChat({ id })).chat?.state, { timeout: 5000 }).toBe(ChatState.IDLE);

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 20 }); });
    afterAll(() => server.close());

    it('keeps attachments, images with their bytes, and rejects oversize ones', async () => {
        const png = new Uint8Array([137, 80, 78, 71]);
        const made = await chats().createChat({ text: 'look', mode: ChatMode.ASK, attachments: [
            { name: 'shot.png', mimeType: 'image/png', data: png }, { name: 'notes.txt', mimeType: 'text/plain', data: new TextEncoder().encode('hi') },
        ] });
        expect(made.chat?.mode).toBe(ChatMode.ASK);
        expect(made.message?.attachments.map(a => [a.name, a.sizeBytes, a.data.length])).toEqual([['shot.png', 4n, 4], ['notes.txt', 2n, 0]]);
        const big = new Uint8Array(10 * 1024 * 1024 + 1);
        await expect(chats().sendMessage({ chatId: made.chat!.id, text: 'x', attachments: [{ name: 'big.bin', data: big }] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await idle(made.chat!.id);
        const { messages } = await chats().listMessages({ chatId: made.chat!.id });
        expect(messages.at(-1)?.usage?.outputTokens).toBeGreaterThan(0n);
    });

    it('lists attachments without bytes on request and serves them by id', async () => {
        const png = new Uint8Array([137, 80, 78, 71]);
        const made = await chats().createChat({ text: 'look', attachments: [{ name: 'shot.png', mimeType: 'image/png', data: png }] });
        const id = made.chat!.id;
        await idle(id);
        const { messages } = await chats().listMessages({ chatId: id, omitAttachmentData: true });
        const mine = messages.find(m => m.attachments.length > 0)!;
        expect(mine.attachments.map(a => [a.id, a.name, a.sizeBytes, a.data.length])).toEqual([['a1', 'shot.png', 4n, 0]]);
        // Without the flag the bytes still come along, now with ids.
        const full = (await chats().listMessages({ chatId: id })).messages.find(m => m.id === mine.id)!;
        expect(full.attachments.map(a => [a.id, a.data.length])).toEqual([['a1', 4]]);
        const { attachment } = await chats().getAttachment({ chatId: id, messageId: mine.id, attachmentId: 'a1' });
        expect([...attachment?.data ?? []]).toEqual([...png]);
        await expect(chats().getAttachment({ chatId: id, messageId: mine.id, attachmentId: 'a2' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(chats().getAttachment({ chatId: id, messageId: 'nope', attachmentId: 'a1' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('accepts a message that is only attachments, but not an empty one', async () => {
        const png = new Uint8Array([137, 80, 78, 71]);
        const made = await chats().createChat({ text: '', attachments: [{ name: 'shot.png', mimeType: 'image/png', data: png }] });
        expect(made.chat?.title).toBe('shot.png');
        expect(made.message?.parts).toEqual([]);
        expect(made.message?.attachments.map(a => a.name)).toEqual(['shot.png']);
        await idle(made.chat!.id);
        const sent = await chats().sendMessage({ chatId: made.chat!.id, text: ' ', attachments: [{ name: 'b.png', mimeType: 'image/png', data: png }] });
        expect(sent.message?.attachments.map(a => a.name)).toEqual(['b.png']);
        await expect(chats().sendMessage({ chatId: made.chat!.id, text: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(chats().createChat({ text: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await idle(made.chat!.id);
    });

    it('answers two questions asked together in one call, multi-select included', async () => {
        const { chat } = await chats().getChat({ id: 'chat-coc-release' });
        expect(chat?.state).toBe(ChatState.NEEDS_YOU);
        expect(chat?.pendingQuestions.map(q => [q.id, q.multiple])).toEqual([['q-release-day', false], ['q-release-platforms', true]]);
        expect(chat?.pendingQuestion?.id).toBe('q-release-day');
        await expect(chats().answerQuestion({ chatId: 'chat-coc-release', answers: [{ questionId: 'q-release-day', options: ['Wednesday'] }] }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        const answered = await chats().answerQuestion({ chatId: 'chat-coc-release', answers: [
            { questionId: 'q-release-day', options: ['Wednesday'] },
            { questionId: 'q-release-platforms', options: ['macOS', 'Linux'] },
        ] });
        expect(answered.chat?.pendingQuestions).toEqual([]);
        expect(answered.chat?.pendingQuestion).toBeUndefined();
        const { messages } = await chats().listMessages({ chatId: 'chat-coc-release' });
        const asked = messages.flatMap(m => m.parts).flatMap(p => p.kind.case === 'question' ? [[p.kind.value.id, p.kind.value.answer]] : []);
        expect(asked).toEqual([['q-release-day', 'Wednesday'], ['q-release-platforms', 'macOS, Linux']]);
        await idle('chat-coc-release');
    });

    it('queues messages sent while working, drops one, steers another, then drains', async () => {
        const made = await chats().createChat({ text: 'one two three four five six seven eight' });
        const id = made.chat!.id;
        const q1 = await chats().sendMessage({ chatId: id, text: 'queued first' });
        await chats().sendMessage({ chatId: id, text: 'queued second', mode: ChatMode.RALPH });
        const working = (await chats().getChat({ id })).chat!;
        expect(working.queued.map(q => q.text)).toEqual(['queued first', 'queued second']);
        const after = await chats().deleteMessage({ chatId: id, messageId: q1.message!.id });
        expect(after.text).toBe('queued first');
        expect(after.chat?.queued.map(q => q.text)).toEqual(['queued second']);
        await chats().sendMessage({ chatId: id, text: 'steer now', delivery: DeliveryMode.STEER });
        await idle(id);
        await expect.poll(async () => (await chats().getChat({ id })).chat?.queued.length, { timeout: 5000 }).toBe(0);
        await idle(id);
        const { messages } = await chats().listMessages({ chatId: id });
        expect(messages.filter(m => m.role === Role.USER).map(text)).toEqual(['one two three four five six seven eight', 'steer now', 'queued second']);
        expect((await chats().getChat({ id })).chat?.mode).toBe(ChatMode.RALPH);
    });

    it('keeps a queued message\'s attachments and sends them when the queue drains', async () => {
        const png = new Uint8Array([137, 80, 78, 71]);
        const made = await chats().createChat({ text: 'one two three four five six seven eight' });
        const id = made.chat!.id;
        await chats().sendMessage({ chatId: id, text: 'with a photo', attachments: [{ name: 'shot.png', mimeType: 'image/png', data: png }] });
        const queued = (await chats().getChat({ id })).chat!.queued;
        expect(queued[0].attachments.map(a => [a.name, a.sizeBytes, a.data.length])).toEqual([['shot.png', 4n, 0]]);
        await expect.poll(async () => (await chats().getChat({ id })).chat?.queued.length, { timeout: 5000 }).toBe(0);
        await idle(id);
        const sent = (await chats().listMessages({ chatId: id })).messages.find(m => m.role === Role.USER && text(m) === 'with a photo')!;
        expect(sent.attachments.map(a => [a.name, a.data.length])).toEqual([['shot.png', 4]]);
    });

    it('has a start_thread call with its input and the thread it started', async () => {
        const { messages } = await chats().listMessages({ chatId: 'chat-coc-project', toolOutputMaxBytes: 0, keepToolNames: ['start_thread'] });
        const call = messages.flatMap(m => m.parts).find(p => p.kind.case === 'toolCall' && p.kind.value.name === 'start_thread');
        expect(call?.kind.case === 'toolCall' && JSON.parse(call.kind.value.output)).toEqual({ thread: 'chat-coc-api' });
        expect(call?.kind.case === 'toolCall' && JSON.parse(call.kind.value.inputJson)).toMatchObject({ title: 'Move the API to Protobuf' });
    });

    it('retries a photo-only message with empty text', async () => {
        const made = await chats().createChat({ text: '', attachments: [{ name: 'p.png', mimeType: 'image/png', data: new Uint8Array([1]) }] });
        const id = made.chat!.id;
        await idle(id);
        const { messages } = await chats().listMessages({ chatId: id });
        await expect(chats().updateMessage({ message: { id: messages[1].id, chatId: id }, updateMask: { paths: ['text'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        const retried = await chats().updateMessage({ message: { id: messages[0].id, chatId: id }, updateMask: { paths: ['text'] } });
        expect(retried.message?.attachments.map(a => a.name)).toEqual(['p.png']);
    });

    it('retries, edits with a removal event, and forks at a message', async () => {
        const made = await chats().createChat({ text: 'first' });
        const id = made.chat!.id;
        await idle(id);
        let { messages } = await chats().listMessages({ chatId: id });
        // Retry = UpdateMessage "text" with the same text.
        const retried = await chats().updateMessage({ message: { id: messages[0].id, chatId: id, parts: [{ kind: { case: 'text', value: 'first' } }] }, updateMask: { paths: ['text'] } });
        expect(text(retried.message!)).toBe('first');
        await idle(id);
        ({ messages } = await chats().listMessages({ chatId: id }));
        expect(messages.map(m => m.role)).toEqual([Role.USER, Role.ASSISTANT]);

        const controller = new AbortController();
        const removed: string[] = [];
        const reading = (async () => {
            try {
                for await (const res of watchOne(server.url, { case: 'chat', value: { chatId: id } }, controller.signal)) {
                    if (res.event.case === 'removedMessageId') {removed.push(res.event.value);}
                }
            } catch (err) { if (!(err instanceof ConnectError && err.code === Code.Canceled)) {throw err;} }
        })();
        await new Promise(r => setTimeout(r, 50));
        const edited = await chats().updateMessage({ message: { id: messages[0].id, chatId: id, parts: [{ kind: { case: 'text', value: 'second try' } }] }, updateMask: { paths: ['text'] } });
        expect(text(edited.message!)).toBe('second try');
        await expect.poll(() => removed.sort()).toEqual(messages.map(m => m.id).sort());
        controller.abort();
        await reading;
        await idle(id);
        await expect(chats().updateMessage({ message: { id: 'nope', chatId: id, parts: [{ kind: { case: 'text', value: 'x' } }] }, updateMask: { paths: ['text'] } })).rejects.toMatchObject({ code: Code.NotFound });
        const assistant = (await chats().listMessages({ chatId: id })).messages.find(m => m.role === Role.ASSISTANT)!;
        await expect(chats().updateMessage({ message: { id: assistant.id, chatId: id, parts: [{ kind: { case: 'text', value: 'x' } }] }, updateMask: { paths: ['text'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });

        ({ messages } = await chats().listMessages({ chatId: id }));
        const fork = await chats().forkChat({ chatId: id, messageId: messages[0].id });
        expect(fork.chat?.id).not.toBe(id);
        expect((await chats().listMessages({ chatId: fork.chat!.id })).messages.map(text)).toEqual(['second try']);
    });

    it('archives and moves chats, and lists archived ones only when asked', async () => {
        const made = (await chats().createChat({ text: 'to move' })).chat!;
        await idle(made.id);
        const moved = (await chats().updateChat({ chat: { id: made.id, projectId: 'proj-coc' }, updateMask: { paths: ['project_id'] } })).chat!;
        expect(moved).toMatchObject({ projectId: 'proj-coc', kind: ChatKind.THREAD });
        expect(moved.id).not.toBe(made.id);
        expect((await chats().getChat({ id: made.id })).chat?.archived).toBe(true);
        const visible = async (req: object) => (await chats().listChats({ allProjects: true, includeDone: true, ...req })).chats.map(c => c.id);
        expect(await visible({})).not.toContain(made.id);
        expect(await visible({ includeArchived: true })).toContain(made.id);
        await chats().updateChat({ chat: { id: moved.id, archived: true }, updateMask: { paths: ['archived'] } });
        expect(await visible({})).not.toContain(moved.id);
    });

    it('pins (which unarchives), files, and moves a chat into a repo with UpdateChat', async () => {
        const made = (await chats().createChat({ text: 'to file' })).chat!;
        await idle(made.id);
        await chats().updateChat({ chat: { id: made.id, archived: true }, updateMask: { paths: ['archived'] } });
        const pinned = (await chats().updateChat({ chat: { id: made.id, pinned: true, folderId: 'folder-a' }, updateMask: { paths: ['pinned', 'folder_id'] } })).chat!;
        expect(pinned).toMatchObject({ pinned: true, archived: false, folderId: 'folder-a' });
        const inRepo = (await chats().updateChat({ chat: { id: made.id, repoId: 'repo-shortcuts' }, updateMask: { paths: ['repo_id'] } })).chat!;
        expect(inRepo).toMatchObject({ repoId: 'repo-shortcuts', projectId: '', archived: false });
        expect(inRepo.id).not.toBe(made.id);
        expect((await chats().getChat({ id: made.id })).chat?.archived).toBe(true);
        await expect(chats().updateChat({ chat: { id: inRepo.id }, updateMask: { paths: ['project_id', 'repo_id'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('keeps updated_at when UpdateChat marks read, pins or renames, so lists do not re-sort', async () => {
        const before = (await chats().getChat({ id: 'chat-global-2' })).chat!;
        const after = (await chats().updateChat({ chat: { id: 'chat-global-2', unread: false, pinned: true, title: 'Kept' }, updateMask: { paths: ['unread', 'pinned', 'title'] } })).chat!;
        expect(after.title).toBe('Kept');
        expect(after.updatedAt).toEqual(before.updatedAt);
    });

    it('answers several questions at once and retries a usage limit now', async () => {
        await expect(chats().answerQuestion({ chatId: 'chat-coc-icon', answers: [{ questionId: 'q-icon', options: [] }] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const answered = await chats().answerQuestion({ chatId: 'chat-coc-icon', answers: [{ questionId: 'q-icon', options: ['Glyph'], text: 'in blue' }] });
        expect(answered.chat?.pendingQuestion).toBeUndefined();
        const waiting = (await chats().getChat({ id: 'chat-global-2' })).chat!;
        expect(waiting.usageLimit?.attempt).toBe(1);
        const retried = await chats().retryNow({ chatId: 'chat-global-2' });
        expect(retried.chat?.usageLimit).toBeUndefined();
        await expect(chats().retryNow({ chatId: 'chat-global-2' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });
});

describe('mock CoC server: extensions and slash commands', () => {
    let server: MockCocServer;
    const transport = () => createCocTransport({ baseUrl: server.url });
    const chats = () => createCocClient(ChatService, transport());
    const extensions = () => createCocClient(ExtensionService, transport());
    const plugins = async (req: { projectId?: string; chatId?: string } = {}) =>
        (await extensions().listExtensions({ kinds: [ExtensionKind.PLUGIN], ...req })).extensions;

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 20 }); });
    afterAll(() => server.close());

    it('lists plugins with chat > project > global enablement, and sets or clears a chat override', async () => {
        expect((await plugins()).map(p => [p.id, p.enabled, p.globalSetting])).toEqual([
            ['plugin:code-review@claude-plugins', true, ExtensionSetting.UNSPECIFIED],
            ['plugin:github-tools@acme-plugins', false, ExtensionSetting.OFF],
        ]);
        expect((await plugins({ projectId: 'proj-coc', chatId: 'chat-coc-api' })).map(p => [p.enabled, p.projectSetting]))
            .toEqual([[true, ExtensionSetting.UNSPECIFIED], [true, ExtensionSetting.ON]]);

        const id = 'plugin:github-tools@acme-plugins';
        const chatMask = { paths: ['chat_setting'] };
        const off = await extensions().updateExtension({ extension: { id, chatSetting: ExtensionSetting.OFF }, updateMask: chatMask, chatId: 'chat-coc-api', projectId: 'proj-coc' });
        expect([off.extension?.enabled, off.extension?.chatSetting, off.extension?.projectSetting]).toEqual([false, ExtensionSetting.OFF, ExtensionSetting.ON]);
        const cleared = await extensions().updateExtension({ extension: { id }, updateMask: chatMask, chatId: 'chat-coc-api', projectId: 'proj-coc' });
        expect([cleared.extension?.enabled, cleared.extension?.chatSetting]).toEqual([true, ExtensionSetting.UNSPECIFIED]);
        await expect(extensions().updateExtension({ extension: { id: 'plugin:nope' }, updateMask: chatMask, chatId: 'c' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(extensions().updateExtension({ extension: { id }, updateMask: { paths: ['project_setting'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(extensions().updateExtension({ extension: { id }, updateMask: { paths: ['auto_update'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('installs and updates plugins, browses the catalog, and manages marketplaces', async () => {
        const available = (await extensions().listExtensions({ kinds: [ExtensionKind.PLUGIN], available: true })).extensions;
        expect(available.filter(x => !x.installed).map(x => [x.id, x.supported])).toEqual([
            ['plugin:docs-writer@claude-plugins', true], ['plugin:lsp-pack@claude-plugins', false],
        ]);
        expect((await extensions().getExtension({ id: 'plugin:docs-writer@claude-plugins' })).extension).toMatchObject({ installed: false, skills: ['docs'], hooks: true });
        const installed = await extensions().installExtension({ kind: ExtensionKind.PLUGIN, source: 'docs-writer@claude-plugins' });
        expect([installed.extension?.installed, installed.extension?.enabled]).toEqual([true, true]);
        await expect(extensions().installExtension({ kind: ExtensionKind.PLUGIN, source: 'lsp-pack@claude-plugins' })).rejects.toMatchObject({ code: Code.FailedPrecondition });

        const updated = await extensions().installExtension({ kind: ExtensionKind.PLUGIN, source: 'github-tools@acme-plugins' });
        expect([updated.extension?.version, updated.extension?.updateVersion]).toEqual(['0.5.0', '']);

        const markets = (await extensions().listExtensions({ kinds: [ExtensionKind.MARKETPLACE] }));
        expect(markets.extensions.map(m => [m.name, m.autoUpdate])).toEqual([['claude-plugins', ExtensionSetting.UNSPECIFIED], ['acme-plugins', ExtensionSetting.OFF]]);
        expect(markets.autoUpdate).toBe(true);
        await extensions().updateExtension({ extension: { autoUpdate: ExtensionSetting.OFF }, updateMask: { paths: ['auto_update'] } });
        expect((await extensions().listExtensions({})).autoUpdate).toBe(false);
        const on = await extensions().updateExtension({ extension: { id: 'marketplace:acme-plugins', autoUpdate: ExtensionSetting.ON }, updateMask: { paths: ['auto_update'] } });
        expect(on.extension?.autoUpdate).toBe(ExtensionSetting.ON);

        await expect(extensions().deleteExtension({ id: 'marketplace:acme-plugins' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await extensions().deleteExtension({ id: 'marketplace:acme-plugins', force: true });
        expect((await plugins()).map(p => p.id)).not.toContain('plugin:github-tools@acme-plugins');
        const added = await extensions().installExtension({ kind: ExtensionKind.MARKETPLACE, source: 'https://github.com/acme/more-plugins' });
        expect(added.extension?.id).toBe('marketplace:more-plugins');
    });

    it('lists built-in commands then enabled skills, sends a skill, and compacts', async () => {
        const { commands } = await chats().listCommands({ repoId: 'repo-shortcuts' });
        expect(commands.map(c => [c.name, c.kind, c.builtin])).toEqual([
            ['compact', CommandKind.COMPACT, true], ['model', CommandKind.MODEL, true],
            ['draft', CommandKind.SKILL, false], ['impl', CommandKind.SKILL, false], ['terse-replies', CommandKind.SKILL, false],
        ]);
        expect((await chats().listCommands({ chatId: 'chat-global-1' })).commands.map(c => c.name)).not.toContain('impl');
        expect(await chats().runCommand({ chatId: 'chat-global-1', name: 'kusto' })).toMatchObject({ handled: false });
        await expect(chats().runCommand({ chatId: 'nope', name: 'kusto' })).rejects.toMatchObject({ code: Code.NotFound });
        const canvasExtensions = await createCocClient(ExtensionService, transport()).listExtensions({ kinds: [ExtensionKind.CANVAS_EXTENSION], repoId: 'repo-shortcuts' });
        expect(canvasExtensions.extensions).toEqual([]);

        const made = await chats().createChat({ text: 'Spec the inbox', skills: ['draft'] });
        await expect(chats().sendMessage({ chatId: made.chat!.id, text: 'x', skills: ['nope'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect.poll(async () => (await chats().getChat({ id: made.chat!.id })).chat?.state, { timeout: 5000 }).toBe(ChatState.IDLE);
        const compacted = await chats().compactChat({ chatId: made.chat!.id, instructions: 'keep the open questions' });
        expect(compacted.chat?.contextPercent).toBeLessThanOrEqual(3);
        const { messages } = await chats().listMessages({ chatId: made.chat!.id });
        expect(messages.at(-1)?.parts[0].kind.value).toBe('Compacted the conversation, focusing on: keep the open questions');
    });
});

describe('mock CoC server: project context', () => {
    let server: MockCocServer;
    const projects = () => createCocClient(ProjectService, createCocTransport({ baseUrl: server.url }));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(() => server.close());

    it('lists, adds, updates, clones and deletes context items', async () => {
        const api = projects();
        const start = (await api.listContextItems({ projectId: 'proj-coc' })).items;
        expect(start.map(i => i.id)).toEqual(['repo-shortcuts', 'repo-ios', 'repo:dev.azure.com/example/platform/infra']);
        expect(start[0].pinnedFiles).toEqual(['AGENTS.md']);

        const added = (await api.createContextItems({ projectId: 'proj-coc', repos: [
            { url: 'https://github.com/example/website', branch: 'dev' },
            { url: 'https://github.com/example/shortcuts' },
        ] })).items;
        const site = added.find(i => i.url === 'https://github.com/example/website')!;
        expect(added).toHaveLength(4);
        expect(site).toMatchObject({ kind: ContextKind.GITHUB, name: 'example/website', branch: 'dev', checkout: CheckoutState.NONE });

        const pinned = (await api.updateContextItem({
            projectId: 'proj-coc', item: { id: site.id, branch: '', pinnedFiles: ['docs/plan.md'] }, updateMask: { paths: ['branch', 'pinned_files'] },
        })).items.find(i => i.id === site.id)!;
        expect(pinned).toMatchObject({ branch: '', pinnedFiles: ['docs/plan.md'] });

        const cloned = (await api.updateContextItem({ projectId: 'proj-coc', item: { id: site.id, checkout: CheckoutState.CLONING }, updateMask: { paths: ['checkout'] } })).items.find(i => i.id === site.id)!;
        expect(cloned.checkout).toBe(CheckoutState.MANAGED);

        expect((await api.deleteContextItem({ projectId: 'proj-coc', itemId: site.id })).items).toHaveLength(3);
    });

    it('answers errors with the right codes', async () => {
        const api = projects();
        const code = (p: Promise<unknown>) => p.then(() => Code.OK, (err: ConnectError) => err.code);
        expect(await code(api.listContextItems({ projectId: 'nope' }))).toBe(Code.NotFound);
        expect(await code(api.deleteContextItem({ projectId: 'proj-coc', itemId: 'nope' }))).toBe(Code.NotFound);
        expect(await code(api.createContextItems({ projectId: 'proj-coc', repos: [{ url: 'https://me:secret@github.com/a/b' }] }))).toBe(Code.InvalidArgument);
        expect(await code(api.updateContextItem({ projectId: 'proj-coc', item: { id: 'repo-ios' }, updateMask: { paths: ['name'] } }))).toBe(Code.InvalidArgument);
        expect(await code(api.listRemoteRepos({ login: 'signed-out', source: { case: 'adoOrgs', value: {} } }))).toBe(Code.FailedPrecondition);
    });

    it('lists remote repos for the pickers', async () => {
        const api = projects();
        const gh = await api.listRemoteRepos({ source: { case: 'github', value: { query: 'coc' } } });
        expect(gh.entries.map(e => e.name)).toEqual(['example/coc-ios']);
        const orgs = await api.listRemoteRepos({ source: { case: 'adoOrgs', value: {} } });
        const projs = await api.listRemoteRepos({ source: { case: 'adoProjects', value: { org: orgs.entries[0].name } } });
        const repos = await api.listRemoteRepos({ source: { case: 'ado', value: { org: 'example', project: projs.entries[1].name } } });
        expect(repos.entries.map(e => e.url)).toEqual(['https://dev.azure.com/example/platform/_git/infra', 'https://dev.azure.com/example/platform/_git/pipelines']);
    });
});

describe('mock ProjectService saved environments', () => {
    it('lists, creates, updates and deletes saved environments', async () => {
        const { createMockEnvironments, defaultMockEnvironments } = await import('../src/mock/mock-environments');
        const svc = createMockEnvironments(defaultMockEnvironments()) as any;
        expect((await svc.listSavedEnvironments({})).environments.map((e: any) => e.name)).toEqual(['Node app']);
        const { environment } = await svc.createSavedEnvironment({ environment: { name: 'Py', repos: [], variables: {} }, secrets: { KEY: 'v' } });
        expect(environment.secretNames).toEqual(['KEY']);
        const { environment: updated } = await svc.updateSavedEnvironment({ environment: { id: environment.id, name: 'Python' }, updateMask: { paths: ['name'] }, setSecrets: {}, removeSecrets: ['KEY'] });
        expect(updated).toMatchObject({ name: 'Python', secretNames: [] });
        await svc.deleteSavedEnvironment({ id: environment.id });
        expect((await svc.listSavedEnvironments({})).environments.map((e: any) => e.id)).not.toContain(environment.id);
    });
});

describe('mock CoC server: usage limit and comments', () => {
    let server: MockCocServer;
    const transport = () => createCocTransport({ baseUrl: server.url });
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('clears a usage limit when a new turn starts', async () => {
        const chats = createCocClient(ChatService, transport());
        expect((await chats.getChat({ id: 'chat-global-2' })).chat?.usageLimit).toBeDefined();
        const sent = await chats.sendMessage({ chatId: 'chat-global-2', text: 'try again' });
        expect(sent.chat?.usageLimit).toBeUndefined();
        expect((await chats.getChat({ id: 'chat-global-2' })).chat?.usageLimit).toBeUndefined();
    });

    it('creates, replies to, updates, counts, asks AI about and deletes comments', async () => {
        const comments = createCocClient(CommentService, transport());
        const target = { repoId: 'repo-shortcuts', kind: 'file', key: 'tasks/plan.md' };
        await expect(comments.listComments({ target: { ...target, kind: 'nope' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const made = (await comments.createComment({ target, data: { comment: 'Tighten this', author: 'Me' } })).comment!;
        expect(made.target).toMatchObject(target);
        expect(made.data).toMatchObject({ comment: 'Tighten this', status: 'open' });
        expect(decodeCommentId(made.id)).toMatchObject({ workspaceId: 'repo-shortcuts', kind: 'file', key: 'tasks/plan.md' });

        const reply = (await comments.createComment({ parentId: made.id, data: { text: 'Done', author: 'Me' } })).comment!;
        expect(reply).toMatchObject({ parentId: made.id, text: 'Done', author: 'Me' });
        const edited = (await comments.updateComment({ comment: { id: reply.id, text: 'Done now' }, updateMask: { paths: ['text'] } })).comment!;
        expect(edited.text).toBe('Done now');
        const resolved = (await comments.updateComment({ comment: { id: made.id, data: { status: 'resolved' } }, updateMask: { paths: ['data.status'] } })).comment!;
        expect(resolved.data).toMatchObject({ status: 'resolved', comment: 'Tighten this' });
        await expect(comments.updateComment({ comment: { id: made.id }, updateMask: { paths: ['data.id'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });

        expect((await comments.listComments({ target: { repoId: 'repo-shortcuts', kind: 'file' }, view: CommentView.COUNTS })).counts).toEqual({ 'tasks/plan.md': 1n });
        const asked = await comments.createComment({ parentId: made.id, askAi: true, data: { question: 'Why?' } });
        expect(asked.comment?.isAi).toBe(true);
        expect(asked.answer).toContain('Why?');
        expect(asked.parent?.replies).toHaveLength(2);
        await expect(comments.createComment({ target: { repoId: 'repo-shortcuts', kind: 'file', key: 'x' }, askAi: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect((await comments.getComment({ id: reply.id })).comment?.text).toBe('Done now');
        expect((await comments.listComments({ target: { repoId: 'repo-shortcuts', kind: 'file' } })).comments).toHaveLength(1);

        await comments.deleteComment({ id: reply.id });
        expect((await comments.getComment({ id: made.id })).comment?.replies).toHaveLength(1);
        await comments.deleteComment({ id: made.id });
        await expect(comments.getComment({ id: made.id })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(comments.getComment({ id: 'garbage' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});
