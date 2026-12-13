import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate, type FieldMask } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    ChatKind, ChatSchema, ChatService, ChatState, MessageSchema, PartSchema, Role,
    type Chat, type Message, type WatchChatResponse, type WatchChatsResponse,
} from '../gen/coc/v1/chat_pb';
import { ProjectSchema, ProjectService, RepoSchema, type Project, type WatchProjectsResponse } from '../gen/coc/v1/project_pb';
import { DeviceSchema, DeviceService, PairingMode, PairingPayloadSchema, type Device } from '../gen/coc/v1/device_pb';
import { DocumentKind, DocumentService, DocumentSchema, type Document } from '../gen/coc/v1/document_pb';
import { ProviderService } from '../gen/coc/v1/provider_pb';
import { ScheduleRunSchema, ScheduleRunStatus, ScheduleService, type Schedule } from '../gen/coc/v1/schedule_pb';
import { snippetAround } from '../search';
import { encodePairingQr } from '../pairing';
import { ServerSchema, ServerService } from '../gen/coc/v1/server_pb';
import { API_VERSION } from '../api-version';
import { defaultMockData, type MockData } from './fixtures';
import { RepoService } from '../gen/coc/v1/repo_pb';
import { createMockRepoService, defaultMockRepos, type MockRepo } from './mock-repo';
import { PullRequestService } from '../gen/coc/v1/pull_request_pb';
import { createMockPullRequestService, defaultMockPullRequests, type MockPullRequest } from './mock-pull-requests';
import { WorkItemService, type WorkItem } from '../gen/coc/v1/work_item_pb';
import { createMockWorkItemService, defaultMockWorkItems } from './mock-work-items';
import { SkillService } from '../gen/coc/v1/skill_pb';
import { createMockSkillService, defaultMockSkills } from './mock-skills';
import { SandboxService } from '../gen/coc/v1/sandbox_pb';
import { createMockSandboxService, defaultMockSandboxes } from './mock-sandboxes';
import { RemoteServerService } from '../gen/coc/v1/remote_server_pb';
import { AdminService } from '../gen/coc/v1/admin_pb';
import { createMockAdminService, defaultMockLogs, defaultMockSettings } from './mock-admin';
import { createMockRemoteServerService, defaultMockRemoteServers } from './mock-remote-servers';


export interface MockServiceOptions {
    /** Starting data; defaults to {@link defaultMockData}. */
    data?: MockData;
    /** Delay between streamed reply words, ms. 0 streams as fast as possible (tests). */
    replyDelayMs?: number;
    /** Name GetServer reports. */
    name?: string;
    /** Idle time before a stream sends a heartbeat, ms. Default 15000. */
    heartbeatMs?: number;
    /** Repository contents keyed by repo id; defaults to {@link defaultMockRepos}. */
    repos?: Record<string, MockRepo>;
    /** Pull requests keyed by repo id; defaults to {@link defaultMockPullRequests}. */
    pullRequests?: Record<string, MockPullRequest[]>;
    /** Work items keyed by repo id; defaults to {@link defaultMockWorkItems}. */
    workItems?: Record<string, WorkItem[]>;
}

type StoreEvent = { chat?: Chat; removedChatId?: string; message?: Message; project?: Project; removedProjectId?: string };
type Listener = (event: StoreEvent) => void;

/** In-memory CoC state with change listeners, shared by every mock service. */
export class MockStore {
    readonly data: MockData;
    private listeners = new Set<Listener>();
    private nextId = 1;
    private sent = new Map<string, { message: Message; chat: Chat }>();

    constructor(data: MockData) {
        this.data = data;
    }

    id(prefix: string): string {
        return `${prefix}-mock-${this.nextId++}`;
    }

    subscribe(listener: Listener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    emit(event: StoreEvent): void {
        for (const listener of [...this.listeners]) {listener(event);}
    }

    project(id: string): Project {
        const project = this.data.projects.find(p => p.id === id);
        if (!project) {throw new ConnectError(`project ${id} not found`, Code.NotFound);}
        return project;
    }

    chat(id: string): Chat {
        const chat = this.data.chats.find(c => c.id === id);
        if (!chat) {throw new ConnectError(`chat ${id} not found`, Code.NotFound);}
        return chat;
    }

    touch(chat: Chat, changes: Partial<Chat> = {}): Chat {
        Object.assign(chat, changes, { updatedAt: timestampFromDate(new Date()) });
        this.emit({ chat });
        return chat;
    }

    sentFor(key: string) { return key ? this.sent.get(key) : undefined; }
    rememberSent(key: string, value: { message: Message; chat: Chat }) { if (key) {this.sent.set(key, value);} }
}

function page<T>(items: T[], pageSize: number, pageToken: string): { items: T[]; next: string } {
    const start = pageToken ? Number.parseInt(pageToken, 10) || 0 : 0;
    const size = pageSize > 0 ? pageSize : items.length || 1;
    const end = start + size;
    return { items: items.slice(start, end), next: end < items.length ? String(end) : '' };
}

const byRecent = <T extends { pinned?: boolean; updatedAt?: { seconds: bigint; nanos: number } }>(a: T, b: T) =>
    Number(!!b.pinned) - Number(!!a.pinned) || Number((b.updatedAt?.seconds ?? 0n) - (a.updatedAt?.seconds ?? 0n));

function applyMask<T extends object>(target: T, source: T, mask: FieldMask | undefined, allowed: readonly string[]): void {
    for (const path of mask?.paths ?? []) {
        const key = path.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
        if (!allowed.includes(key)) {throw new ConnectError(`field ${path} can't be updated`, Code.InvalidArgument);}
        (target as Record<string, unknown>)[key] = (source as Record<string, unknown>)[key];
    }
}

function matches(chat: Chat, filter: { projectId: string; kinds: ChatKind[]; includeDone: boolean; allProjects: boolean; states: ChatState[] }): boolean {
    return (filter.allProjects || chat.projectId === filter.projectId)
        && (filter.kinds.length === 0 || filter.kinds.includes(chat.kind))
        && (filter.states.length === 0 || filter.states.includes(chat.state))
        && (filter.includeDone || chat.state !== ChatState.DONE);
}

/**
 * Server stream over store events. It subscribes before yielding anything, so
 * no change between the initial snapshot and the live updates is lost, and it
 * yields a heartbeat when nothing else was sent for `heartbeatMs`.
 */
async function* watch<T>(
    store: MockStore,
    signal: AbortSignal,
    heartbeatMs: number,
    heartbeat: T,
    initial: () => T[],
    map: (event: StoreEvent) => T | undefined,
): AsyncGenerator<T> {
    const queue: T[] = [];
    let wake: (() => void) | undefined;
    const unsubscribe = store.subscribe(event => {
        const value = map(event);
        if (value !== undefined) {
            queue.push(value);
            wake?.();
        }
    });
    const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    try {
        for (const value of initial()) {
            yield value;
        }
        while (!signal.aborted) {
            if (queue.length === 0) {
                let timer: NodeJS.Timeout | undefined;
                const idle = new Promise<'idle'>(resolve => { timer = setTimeout(() => resolve('idle'), heartbeatMs); });
                const woke = await Promise.race([new Promise<void>(resolve => { wake = resolve; }), aborted, idle]);
                clearTimeout(timer);
                if (woke === 'idle' && queue.length === 0) {
                    yield heartbeat;
                    continue;
                }
            }
            while (queue.length > 0) {
                yield queue.shift() as T;
            }
        }
    } finally {
        unsubscribe();
    }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Streams a canned assistant reply word by word, the way a real turn streams. */
async function reply(store: MockStore, chat: Chat, prompt: string, delayMs: number): Promise<void> {
    store.touch(chat, { state: ChatState.WORKING, statusLine: 'Thinking' });
    const message = create(MessageSchema, { id: store.id('msg'), chatId: chat.id, role: Role.ASSISTANT, createdAt: timestampFromDate(new Date()), streaming: true,
        parts: [{ id: 'p1', kind: { case: 'text', value: '' } }] });
    store.data.messages.push(message);
    store.emit({ message });
    const words = `Mock reply to: ${prompt}`.split(' ');
    for (let i = 0; i < words.length; i++) {
        if (delayMs > 0) {await sleep(delayMs);}
        if (chat.state !== ChatState.WORKING) {break;}
        message.parts[0] = create(PartSchema, { id: 'p1', kind: { case: 'text', value: words.slice(0, i + 1).join(' ') } });
        store.emit({ message });
    }
    message.streaming = false;
    store.emit({ message });
    const text = message.parts[0].kind.case === 'text' ? message.parts[0].kind.value : '';
    store.touch(chat, { state: chat.state === ChatState.WORKING ? ChatState.IDLE : chat.state, statusLine: '', preview: text.slice(0, 120) });
}

/** Every CoC service, implemented over one in-memory store. */
export function createMockServices(options: MockServiceOptions = {}) {
    const store = new MockStore(options.data ?? defaultMockData());
    const delayMs = options.replyDelayMs ?? 60;
    const heartbeatMs = options.heartbeatMs ?? 15_000;
    const changedProject = (p: Project) => { store.emit({ project: p }); return p; };
    const startedAt = timestampFromDate(new Date());
    const startReply = (chat: Chat, text: string) => { void reply(store, chat, text, delayMs); };

    const server: ServiceImpl<typeof ServerService> = {
        getServer: () => ({ server: create(ServerSchema, { name: options.name ?? 'Mock CoC', version: 'mock', identity: 'mock-server', startedAt, apiVersion: API_VERSION, usageLimitAutoRetry: true }) }),
    };

    const project: ServiceImpl<typeof ProjectService> = {
        listProjects: (req) => {
            const all = store.data.projects.filter(p => req.includeArchived || !p.archivedAt).sort(byRecent);
            const { items, next } = page(all, req.pageSize, req.pageToken);
            return { projects: items, nextPageToken: next };
        },
        getProject: (req) => ({ project: store.project(req.id) }),
        createProject: (req) => {
            if (!req.name.trim()) {throw new ConnectError('name is required', Code.InvalidArgument);}
            const known = store.data.repos;
            const repos = req.repoIds.map(id => clone(RepoSchema, known.find(r => r.id === id) ?? create(RepoSchema, { id, name: id, missing: true })));
            const created = create(ProjectSchema, { id: store.id('proj'), name: req.name, icon: req.icon, color: req.color, repos, updatedAt: timestampFromDate(new Date()) });
            store.data.projects.push(created);
            return { project: changedProject(created) };
        },
        updateProject: (req) => {
            if (!req.project) {throw new ConnectError('project is required', Code.InvalidArgument);}
            const target = store.project(req.project.id);
            if (req.updateMask?.paths.includes('environment_id') && !store.data.environments.some(e => e.id === req.project!.environmentId)) {
                throw new ConnectError(`unknown environment ${req.project.environmentId}`, Code.InvalidArgument);
            }
            applyMask(target, req.project, req.updateMask, ['name', 'icon', 'color', 'pinned', 'archivedAt', 'repos', 'instructions', 'projectChatModel', 'threadModel', 'usageLimitAutoRetry', 'environmentId']);
            target.updatedAt = timestampFromDate(new Date());
            return { project: changedProject(target) };
        },
        watchProjects(req, context) {
            const visible = (p: Project) => req.includeArchived || !p.archivedAt;
            const sent = new Set<string>();
            const send = (p: Project): WatchProjectsResponse => { sent.add(p.id); return { event: { case: 'project', value: p } } as WatchProjectsResponse; };
            const removed = (id: string): WatchProjectsResponse | undefined => {
                if (!sent.delete(id)) {return undefined;}
                return { event: { case: 'removedProjectId', value: id } } as WatchProjectsResponse;
            };
            return watch(store, context.signal, heartbeatMs, { event: { case: 'heartbeat', value: true } } as WatchProjectsResponse,
                () => [...store.data.projects.filter(visible).sort(byRecent).map(send), { event: { case: 'synced', value: true } } as WatchProjectsResponse],
                (e) => {
                    if (e.removedProjectId) {return removed(e.removedProjectId);}
                    if (!e.project) {return undefined;}
                    return visible(e.project) ? send(e.project) : removed(e.project.id);
                });
        },
        listRepos: () => ({ repos: [...store.data.repos].sort((a, b) => a.name.localeCompare(b.name)) }),
        listEnvironments: () => ({ environments: store.data.environments }),
        deleteProject: (req) => {
            store.project(req.id);
            store.data.projects = store.data.projects.filter(p => p.id !== req.id);
            store.emit({ removedProjectId: req.id });
            for (const chat of store.data.chats.filter(c => c.projectId === req.id)) {
                store.emit({ removedChatId: chat.id });
                store.touch(chat, { projectId: '', kind: ChatKind.CHAT, parentChatId: '' });
            }
            return {};
        },
    };

    const provider: ServiceImpl<typeof ProviderService> = {
        listProviders: () => ({ providers: store.data.providers, defaultProvider: store.data.defaultProvider }),
    };

    const chat: ServiceImpl<typeof ChatService> = {
        listChats: (req) => {
            const all = store.data.chats.filter(c => matches(c, req)).sort(byRecent);
            const { items, next } = page(all, req.pageSize, req.pageToken);
            return { chats: items, nextPageToken: next };
        },
        searchChats: (req) => {
            const query = req.query.trim();
            if (!query) {return { results: [] };}
            const limit = Math.min(req.limit > 0 ? req.limit : 20, 100);
            const results = store.data.chats.filter(c => !req.projectId || c.projectId === req.projectId).sort(byRecent).flatMap(c => {
                const title = snippetAround(c.title, query);
                if (title) {return [{ chat: c, messageId: '', ...title }];}
                for (const m of store.data.messages.filter(x => x.chatId === c.id).reverse()) {
                    const text = m.parts.map(p => p.kind.case === 'text' ? p.kind.value : '').join(' ');
                    const hit = snippetAround(text, query);
                    if (hit) {return [{ chat: c, messageId: m.id, ...hit }];}
                }
                return [];
            });
            return { results: results.slice(0, limit) };
        },
        getChat: (req) => ({ chat: store.chat(req.id) }),
        createChat: (req) => {
            if (!req.text.trim()) {throw new ConnectError('text is required', Code.InvalidArgument);}
            const project = req.projectId ? store.project(req.projectId) : undefined;
            const now = timestampFromDate(new Date());
            const kind = project && !req.repoId ? (project.projectChatId ? ChatKind.THREAD : ChatKind.PROJECT_CHAT) : ChatKind.CHAT;
            const created = create(ChatSchema, {
                id: store.id('chat'), kind, state: ChatState.IDLE, title: req.title || req.text.slice(0, 60),
                projectId: req.projectId, repoId: req.repoId, model: req.model,
                parentChatId: kind === ChatKind.THREAD ? project?.projectChatId ?? '' : '',
                preview: req.text.slice(0, 120), createdAt: now, updatedAt: now,
            });
            if (project && kind === ChatKind.PROJECT_CHAT) {project.projectChatId = created.id;}
            store.data.chats.push(created);
            const message = create(MessageSchema, { id: store.id('msg'), chatId: created.id, role: Role.USER, createdAt: now, parts: [{ id: 'p1', kind: { case: 'text', value: req.text } }] });
            store.data.messages.push(message);
            store.emit({ chat: created });
            store.emit({ message });
            startReply(created, req.text);
            return { chat: created, message };
        },
        updateChat: (req) => {
            if (!req.chat) {throw new ConnectError('chat is required', Code.InvalidArgument);}
            const target = store.chat(req.chat.id);
            if (req.updateMask?.paths.includes('state') && ![ChatState.DONE, ChatState.IDLE].includes(req.chat.state)) {
                throw new ConnectError('state can only be set to DONE or IDLE', Code.InvalidArgument);
            }
            applyMask(target, req.chat, req.updateMask, ['title', 'pinned', 'unread', 'state']);
            return { chat: store.touch(target) };
        },
        deleteChat: (req) => {
            store.chat(req.id);
            store.data.chats = store.data.chats.filter(c => c.id !== req.id);
            store.data.messages = store.data.messages.filter(m => m.chatId !== req.id);
            store.emit({ removedChatId: req.id });
            return {};
        },
        stopChat: (req) => {
            const target = store.chat(req.id);
            return { chat: target.state === ChatState.WORKING ? store.touch(target, { state: ChatState.IDLE, statusLine: 'Stopped' }) : target };
        },
        listMessages: (req) => {
            store.chat(req.chatId);
            const newestFirst = store.data.messages.filter(m => m.chatId === req.chatId).reverse();
            const { items, next } = page(newestFirst, req.pageSize, req.pageToken);
            return { messages: items.reverse(), nextPageToken: next };
        },
        sendMessage: (req) => {
            const previous = store.sentFor(req.idempotencyKey);
            if (previous) {return previous;}
            const target = store.chat(req.chatId);
            if (!req.text.trim()) {throw new ConnectError('text is required', Code.InvalidArgument);}
            const message = create(MessageSchema, { id: store.id('msg'), chatId: target.id, role: Role.USER, createdAt: timestampFromDate(new Date()), parts: [{ id: 'p1', kind: { case: 'text', value: req.text } }] });
            store.data.messages.push(message);
            store.emit({ message });
            if (req.model) {target.model = req.model;}
            const result = { message, chat: store.touch(target, { preview: req.text.slice(0, 120) }) };
            store.rememberSent(req.idempotencyKey, result);
            startReply(target, req.text);
            return result;
        },
        answerQuestion: (req) => {
            const target = store.chat(req.chatId);
            if (target.pendingQuestion?.id !== req.questionId) {throw new ConnectError(`question ${req.questionId} is not waiting`, Code.FailedPrecondition);}
            for (const m of store.data.messages.filter(x => x.chatId === target.id)) {
                for (const part of m.parts) {
                    if (part.kind.case === 'question' && part.kind.value.id === req.questionId) { part.kind.value.answer = req.answer; store.emit({ message: m }); }
                }
            }
            const answered = store.touch(target, { pendingQuestion: undefined, unread: false });
            startReply(answered, req.answer);
            return { chat: answered };
        },
        watchChats(req, context) {
            const sent = new Set<string>();
            const send = (c: Chat): WatchChatsResponse => { sent.add(c.id); return { event: { case: 'chat', value: c } } as WatchChatsResponse; };
            const removed = (id: string): WatchChatsResponse | undefined => {
                if (!sent.delete(id)) {return undefined;}
                return { event: { case: 'removedChatId', value: id } } as WatchChatsResponse;
            };
            return watch(store, context.signal, heartbeatMs, { event: { case: 'heartbeat', value: true } } as WatchChatsResponse,
                () => [...store.data.chats.filter(c => matches(c, req)).sort(byRecent).map(send), { event: { case: 'synced', value: true } } as WatchChatsResponse],
                (e) => {
                    if (e.removedChatId) {return removed(e.removedChatId);}
                    if (!e.chat) {return undefined;}
                    return matches(e.chat, req) ? send(e.chat) : removed(e.chat.id);
                });
        },
        watchChat(req, context) {
            const target = store.chat(req.chatId);
            const sentMessages = new Set<string>();
            const sendMessage = (m: Message): WatchChatResponse => { sentMessages.add(m.id); return { event: { case: 'message', value: m } } as WatchChatResponse; };
            return watch(store, context.signal, heartbeatMs, { event: { case: 'heartbeat', value: true } } as WatchChatResponse,
                () => {
                    const first: WatchChatResponse[] = [{ event: { case: 'chat', value: target } } as WatchChatResponse];
                    if (req.afterMessageId) {
                        const all = store.data.messages.filter(m => m.chatId === target.id);
                        const index = all.findIndex(m => m.id === req.afterMessageId);
                        first.push(...all.slice(index + 1).map(sendMessage));
                    }
                    return first;
                },
                (e) => {
                    if (e.chat?.id === target.id) {return { event: { case: 'chat', value: e.chat } } as WatchChatResponse;}
                    if (e.message?.chatId !== target.id) {return undefined;}
                    if (!sentMessages.has(e.message.id) || !e.message.streaming) {return sendMessage(e.message);}
                    const part = e.message.parts[e.message.parts.length - 1];
                    return { event: { case: 'part', value: { messageId: e.message.id, part } } } as WatchChatResponse;
                });
        },
    };

    // Pairing: one open window at a time; secrets are predictable on purpose so tests can use them.
    const pairings = new Map<string, { id: string; mode: PairingMode; expiresAt: Date }>();
    const devices: (Device & { secret: string })[] = [];
    const tunnelToken = () => ({ token: `mock-token-${store.id('tok')}`, expiresAt: timestampFromDate(new Date(Date.now() + 24 * 3_600_000)) });
    const device: ServiceImpl<typeof DeviceService> = {
        startPairing: (req) => {
            if (req.mode === PairingMode.UNSPECIFIED) {throw new ConnectError('mode is required', Code.InvalidArgument);}
            if (req.mode === PairingMode.SSH && !req.sshHost) {throw new ConnectError('ssh_host is required', Code.InvalidArgument);}
            const id = store.id('pair');
            const expiresAt = new Date(Date.now() + 10 * 60_000);
            const secret = `secret-${id}`;
            pairings.set(secret, { id, mode: req.mode, expiresAt });
            const payload = create(PairingPayloadSchema, {
                version: 1, serverName: options.name ?? 'Mock CoC', serverIdentity: 'mock-server', pairingSecret: secret, expiresAt: timestampFromDate(expiresAt),
                connection: req.mode === PairingMode.SSH
                    ? { case: 'ssh', value: { host: req.sshHost, port: req.sshPort || 22, user: req.sshUser || 'mock', hostKeyFingerprints: ['SHA256:mockhostkey'], bootstrapKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', remotePort: 4100 } }
                    : { case: 'tunnel', value: { url: 'https://mock-4100.example.devtunnels.ms', ...(({ token, expiresAt: e }) => ({ token, tokenExpiresAt: e }))(tunnelToken()) } },
            });
            return { pairingId: id, qrText: encodePairingQr(payload), expiresAt: timestampFromDate(expiresAt) };
        },
        cancelPairing: (req) => {
            for (const [secret, p] of pairings) {if (p.id === req.pairingId) {pairings.delete(secret);}}
            return {};
        },
        registerDevice: (req) => {
            const pairing = pairings.get(req.pairingSecret);
            if (!pairing || pairing.expiresAt.getTime() < Date.now()) {throw new ConnectError('pairing code is unknown or expired', Code.PermissionDenied);}
            if (pairing.mode === PairingMode.SSH && !/^(ecdsa-sha2-nistp256|ssh-ed25519) \S+/.test(req.publicKey)) {
                throw new ConnectError('public_key must be an ecdsa-sha2-nistp256 or ssh-ed25519 key', Code.InvalidArgument);
            }
            pairings.delete(req.pairingSecret);
            const now = timestampFromDate(new Date());
            const added = Object.assign(create(DeviceSchema, { id: store.id('dev'), name: req.name || 'Phone', mode: pairing.mode, pairedAt: now, lastSeenAt: now }), { secret: `device-secret-${devices.length + 1}` });
            devices.push(added);
            const token = pairing.mode === PairingMode.DEV_TUNNEL ? tunnelToken() : undefined;
            return { device: clone(DeviceSchema, added), deviceSecret: added.secret, tunnelToken: token?.token ?? '', tunnelTokenExpiresAt: token?.expiresAt };
        },
        renewTunnelAccess: (req) => {
            const found = devices.find(d => d.id === req.deviceId && d.secret === req.deviceSecret && d.mode === PairingMode.DEV_TUNNEL);
            if (!found) {throw new ConnectError('unknown device', Code.PermissionDenied);}
            found.lastSeenAt = timestampFromDate(new Date());
            return tunnelToken();
        },
        listDevices: () => ({ devices: devices.map(d => clone(DeviceSchema, d)) }),
        removeDevice: (req) => {
            const index = devices.findIndex(d => d.id === req.id);
            if (index < 0) {throw new ConnectError(`device ${req.id} not found`, Code.NotFound);}
            devices.splice(index, 1);
            return {};
        },
    };

    const documentEntry = (id: string) => {
        const entry = store.data.documents.find(d => d.document.id === id);
        if (!entry) {throw new ConnectError(`document ${id} not found`, Code.NotFound);}
        return entry;
    };
    const inScope = (d: Document, req: { projectId: string; repoId: string; chatId: string }) => {
        if (req.chatId) {return d.chatId === req.chatId;}
        if (req.projectId) {return d.projectId === req.projectId;}
        if (req.repoId) {return d.repoId === req.repoId;}
        return !d.projectId && !d.repoId;
    };
    const documents: ServiceImpl<typeof DocumentService> = {
        listDocuments: (req) => ({
            documents: store.data.documents.map(d => d.document)
                .filter(d => inScope(d, req) && (req.kind === DocumentKind.UNSPECIFIED || d.kind === req.kind))
                .sort((a, b) => Number((b.updatedAt?.seconds ?? 0n) - (a.updatedAt?.seconds ?? 0n))),
        }),
        getDocument: (req) => {
            const entry = documentEntry(req.id);
            return { document: entry.document, content: entry.content };
        },
        updateDocument: (req) => {
            const entry = documentEntry(req.id);
            if (!entry.document.editable) {throw new ConnectError('this document can only be viewed', Code.FailedPrecondition);}
            if (req.baseRevision && req.baseRevision !== entry.document.revision) {
                throw new ConnectError(`document changed: now at revision ${entry.document.revision}`, Code.Aborted);
            }
            entry.content = req.content;
            entry.document = create(DocumentSchema, { ...entry.document, revision: String(Number(entry.document.revision) + 1), updatedAt: timestampFromDate(new Date()) });
            return { document: entry.document };
        },
        createDocument: (req) => {
            const note = req.kind === DocumentKind.NOTE;
            if (note && !/\.md$/.test(req.path)) {throw new ConnectError('a note needs a path ending in .md', Code.InvalidArgument);}
            const document = create(DocumentSchema, {
                id: store.id('doc'), kind: note ? DocumentKind.NOTE : DocumentKind.ARTIFACT, format: 'markdown', editable: true, revision: '1',
                title: req.title || (note ? req.path.replace(/^.*\//, '').replace(/\.md$/, '') : 'Untitled artifact'),
                path: note ? req.path : '', projectId: req.projectId, repoId: req.repoId, chatId: req.chatId, updatedAt: timestampFromDate(new Date()),
            });
            store.data.documents.push({ document, content: req.content });
            return { document };
        },
        searchDocuments: (req) => {
            if (!req.query.trim()) {throw new ConnectError('query is required', Code.InvalidArgument);}
            const limit = Math.min(req.limit > 0 ? req.limit : 50, 200);
            const inside = store.data.documents.filter(d => inScope(d.document, req));
            const byName = inside.flatMap(d => {
                const hit = snippetAround(d.document.title, req.query, 10_000);
                return hit ? [{ document: d.document, line: 0, ...hit }] : [];
            });
            const byText = inside.filter(d => d.document.kind === DocumentKind.NOTE).flatMap(d => d.content.split('\n').flatMap((text, i) => {
                const hit = snippetAround(text, req.query, 10_000);
                return hit ? [{ document: d.document, line: i + 1, ...hit }] : [];
            }));
            const all = [...byName, ...byText];
            return { results: all.slice(0, limit), truncated: all.length > limit };
        },
        deleteDocument: (req) => {
            const entry = documentEntry(req.id);
            if (entry.document.kind !== DocumentKind.NOTE) {throw new ConnectError('only notes can be deleted', Code.FailedPrecondition);}
            store.data.documents.splice(store.data.documents.indexOf(entry), 1);
            return {};
        },
    };

    const scheduleOf = (id: string): Schedule => {
        const found = store.data.schedules.find(x => x.id === id);
        if (!found) {throw new ConnectError(`schedule ${id} not found`, Code.NotFound);}
        return found;
    };
    const schedule: ServiceImpl<typeof ScheduleService> = {
        listSchedules: (req) => ({ schedules: store.data.schedules.filter(x => !req.projectId || x.projectId === req.projectId) }),
        updateSchedule: (req) => {
            const target = scheduleOf(req.id);
            target.enabled = req.enabled;
            if (!req.enabled) {target.nextRunAt = undefined;}
            return { schedule: target };
        },
        runSchedule: (req) => {
            const target = scheduleOf(req.id);
            const run = create(ScheduleRunSchema, { status: ScheduleRunStatus.RUNNING, startedAt: timestampFromDate(new Date()) });
            target.running = true;
            target.lastRun = run;
            return { schedule: target, run };
        },
    };

    const repo = createMockRepoService(options.repos ?? defaultMockRepos());
    const pullRequests = createMockPullRequestService(options.pullRequests ?? defaultMockPullRequests());
    // A work item run works in a chat in its repo, as on the real server.
    const workItems = createMockWorkItemService(options.workItems ?? defaultMockWorkItems(), (repoId, item) => {
        const now = timestampFromDate(new Date());
        const text = `Work on WI-${item.number}: ${item.title}\n\n${item.description}`.trim();
        const runChat = create(ChatSchema, {
            id: store.id('chat'), kind: ChatKind.CHAT, state: ChatState.WORKING, title: item.title, repoId,
            preview: text.slice(0, 120), createdAt: now, updatedAt: now,
        });
        store.data.chats.push(runChat);
        const message = create(MessageSchema, { id: store.id('msg'), chatId: runChat.id, role: Role.USER, createdAt: now, parts: [{ id: 'p1', kind: { case: 'text', value: text } }] });
        store.data.messages.push(message);
        store.emit({ chat: runChat });
        store.emit({ message });
        startReply(runChat, text);
        return runChat.id;
    });
    const skills = createMockSkillService(defaultMockSkills());
    const sandboxes = createMockSandboxService(defaultMockSandboxes());
    const remoteServers = createMockRemoteServerService(defaultMockRemoteServers());
    const admin = createMockAdminService(defaultMockSettings(), defaultMockLogs());

    const routes = (router: ConnectRouter) => {
        router.service(ScheduleService, schedule);
        router.service(DocumentService, documents);
        router.service(DeviceService, device);
        router.service(ServerService, server);
        router.service(ProjectService, project);
        router.service(ProviderService, provider);
        router.service(ChatService, chat);
        router.service(RepoService, repo);
        router.service(PullRequestService, pullRequests);
        router.service(WorkItemService, workItems);
        router.service(SkillService, skills);
        router.service(SandboxService, sandboxes);
        router.service(RemoteServerService, remoteServers);
        router.service(AdminService, admin);
    };

    return { store, routes, services: [ServerService, ProjectService, ProviderService, ChatService, DeviceService, DocumentService, ScheduleService, RepoService, PullRequestService, WorkItemService, SkillService, SandboxService, RemoteServerService, AdminService] };
}
