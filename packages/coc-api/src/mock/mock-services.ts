import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate, type FieldMask } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    ChatKind, ChatSchema, ChatService, ChatState, MessageSchema, PartSchema, Role,
    type Chat, type Message, type WatchChatResponse, type WatchChatsResponse,
} from '../gen/coc/v1/chat_pb';
import { ProjectSchema, ProjectService, RepoSchema, type Project } from '../gen/coc/v1/project_pb';
import { ProviderService } from '../gen/coc/v1/provider_pb';
import { ServerSchema, ServerService } from '../gen/coc/v1/server_pb';
import { API_VERSION } from '../api-version';
import { defaultMockData, type MockData } from './fixtures';


export interface MockServiceOptions {
    /** Starting data; defaults to {@link defaultMockData}. */
    data?: MockData;
    /** Delay between streamed reply words, ms. 0 streams as fast as possible (tests). */
    replyDelayMs?: number;
    /** Name GetServer reports. */
    name?: string;
}

type Listener = (event: { chat?: Chat; removedChatId?: string; message?: Message }) => void;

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

    emit(event: Parameters<Listener>[0]): void {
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

function matches(chat: Chat, filter: { projectId: string; kinds: ChatKind[]; includeDone: boolean }): boolean {
    return chat.projectId === filter.projectId
        && (filter.kinds.length === 0 || filter.kinds.includes(chat.kind))
        && (filter.includeDone || chat.state !== ChatState.DONE);
}

/** Async queue that turns store events into a server stream, ending when the call is aborted. */
async function* events<T>(store: MockStore, signal: AbortSignal, map: (event: Parameters<Listener>[0]) => T | undefined): AsyncGenerator<T> {
    const queue: T[] = [];
    let wake: (() => void) | undefined;
    const unsubscribe = store.subscribe(event => {
        const value = map(event);
        if (value !== undefined) { queue.push(value); wake?.(); }
    });
    const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    try {
        while (!signal.aborted) {
            if (queue.length === 0) {await Promise.race([new Promise<void>(resolve => { wake = resolve; }), aborted]);}
            while (queue.length > 0) {yield queue.shift() as T;}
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
    const startedAt = timestampFromDate(new Date());
    const startReply = (chat: Chat, text: string) => { void reply(store, chat, text, delayMs); };

    const server: ServiceImpl<typeof ServerService> = {
        getServer: () => ({ server: create(ServerSchema, { name: options.name ?? 'Mock CoC', version: 'mock', identity: 'mock-server', startedAt, apiVersion: API_VERSION }) }),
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
            const known = store.data.projects.flatMap(p => p.repos);
            const repos = [
                ...req.repoIds.map(id => clone(RepoSchema, known.find(r => r.id === id) ?? create(RepoSchema, { id, name: id, missing: true }))),
                ...req.rootPaths.map(rootPath => create(RepoSchema, { id: store.id('repo'), name: rootPath.split('/').filter(Boolean).pop() ?? rootPath, rootPath })),
            ];
            const created = create(ProjectSchema, { id: store.id('proj'), name: req.name, repos, updatedAt: timestampFromDate(new Date()) });
            store.data.projects.push(created);
            return { project: created };
        },
        updateProject: (req) => {
            if (!req.project) {throw new ConnectError('project is required', Code.InvalidArgument);}
            const target = store.project(req.project.id);
            applyMask(target, req.project, req.updateMask, ['name', 'icon', 'color', 'pinned', 'archivedAt', 'repos', 'instructions', 'projectChatModel', 'threadModel']);
            return { project: target };
        },
        deleteProject: (req) => {
            store.project(req.id);
            store.data.projects = store.data.projects.filter(p => p.id !== req.id);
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
            applyMask(target, req.chat, req.updateMask, ['title', 'pinned', 'unread', 'model', 'state']);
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
        async *watchChats(req, context) {
            for (const c of store.data.chats.filter(x => matches(x, req)).sort(byRecent)) {yield { event: { case: 'chat', value: c } } as WatchChatsResponse;}
            yield { event: { case: 'synced', value: true } } as WatchChatsResponse;
            yield* events(store, context.signal, (e): WatchChatsResponse | undefined => {
                if (e.removedChatId) {return { event: { case: 'removedChatId', value: e.removedChatId } } as WatchChatsResponse;}
                if (!e.chat) {return undefined;}
                return matches(e.chat, req)
                    ? { event: { case: 'chat', value: e.chat } } as WatchChatsResponse
                    : { event: { case: 'removedChatId', value: e.chat.id } } as WatchChatsResponse;
            });
        },
        async *watchChat(req, context) {
            const target = store.chat(req.chatId);
            yield { event: { case: 'chat', value: target } } as WatchChatResponse;
            if (req.afterMessageId) {
                const all = store.data.messages.filter(m => m.chatId === target.id);
                const index = all.findIndex(m => m.id === req.afterMessageId);
                for (const m of all.slice(index + 1)) {yield { event: { case: 'message', value: m } } as WatchChatResponse;}
            }
            yield* events(store, context.signal, (e): WatchChatResponse | undefined => {
                if (e.chat?.id === target.id) {return { event: { case: 'chat', value: e.chat } } as WatchChatResponse;}
                if (e.message?.chatId === target.id) {
                    const part = e.message.streaming ? e.message.parts[e.message.parts.length - 1] : undefined;
                    return part
                        ? { event: { case: 'part', value: { messageId: e.message.id, part } } } as WatchChatResponse
                        : { event: { case: 'message', value: e.message } } as WatchChatResponse;
                }
                return undefined;
            });
        },
    };

    const routes = (router: ConnectRouter) => {
        router.service(ServerService, server);
        router.service(ProjectService, project);
        router.service(ProviderService, provider);
        router.service(ChatService, chat);
    };

    return { store, routes, services: [ServerService, ProjectService, ProviderService, ChatService] };
}
