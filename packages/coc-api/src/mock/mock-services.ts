import { clone, create } from '@bufbuild/protobuf';
import { AttachmentSchema, type Attachment } from '../gen/coc/v1/common_pb';
import { limitPartToolOutput, limitToolOutputs, listedMessage } from '../tool-output';
import { findAttachment, withAttachmentRefs } from '../attachments';
import { timestampDate, timestampFromDate, type FieldMask } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    AutoCompactSchema, ChatNoteSchema, ChatPadSchema, CompactState, ChatKind, ChatMode, ChatSchema, ChatService, ChatState, DeliveryMode, MessageSchema, PartSchema, QueuedMessageSchema, Role, UsageSchema,
    type Chat, type Message, type WatchChatResponse, type WatchChatsResponse,
} from '../gen/coc/v1/chat_pb';
import { ProjectSchema, ProjectService, RepoGitSchema, RepoSchema, type Project, type Repo, type WatchProjectsResponse } from '../gen/coc/v1/project_pb';
import { DeviceSchema, PairingMode, PairingPayloadSchema, type Device } from '../gen/coc/v1/device_pb';
import { AutomationRunSchema, AutomationRunStatus, AutomationSchema, AutomationService, AutomationState, type Automation, type AutomationRun } from '../gen/coc/v1/automation_pb';
import { snippetAround } from '../search';
import { parseDocumentId } from '../document-ids';
import { encodePairingQr } from '../pairing';
import { sortProjectsByOrder } from '../project-order';
import { mockPage, typescriptMockCore, type MockApiCore } from './mock-core';
import { ServerSchema, ServerService } from '../gen/coc/v1/server_pb';
import { API_VERSION } from '../api-version';
import { servedMethods } from '../methods';
import { runBatchReads } from '../batch-reads';
import { MessagingService } from '../gen/coc/v1/messaging_pb';
import { EventService } from '../gen/coc/v1/event_pb';
import { createEventService, type ChatWatches, type ProjectWatches } from '../events';
import { notifyOnWrites, ServerChangeFeed, watchChanges } from '../change-feed';
import { createMockMessagingService, createMockMessagingWatch, MockMessaging } from './mock-messaging';
import { taskChatRequest, taskQueue } from './mock-queue';
import { defaultMockData, MOCK_MACHINE, type MockData } from './fixtures';
import { DocumentInfoSchema, DocumentKind, FileSchema, FileService, RootKind, type File, type Root } from '../gen/coc/v1/file_pb';
import { createMockFileService } from './mock-files';
import { createMockPeerService } from './mock-peers';
import { PeerService } from '../gen/coc/v1/peer_pb';
import { mockProjectFeed } from './mock-project-activity';
import { GitService } from '../gen/coc/v1/git_pb';
import { blankMockRepo, createMockGitService, defaultMockRepos, type MockRepo } from './mock-repo';
import { PullRequestService } from '../gen/coc/v1/pull_request_pb';
import { createMockPullRequestService, defaultMockPullRequests, type MockPullRequest } from './mock-pull-requests';
import { WorkItemService, type WorkItem } from '../gen/coc/v1/work_item_pb';
import { createMockWorkItemService, defaultMockWorkItems } from './mock-work-items';
import { commandsFor } from '../commands';
import { ExtensionService } from '../gen/coc/v1/extension_pb';
import { createMockExtensionService, defaultMockExtensions } from './mock-extensions';
import { createMockProviders } from './mock-providers';
import { createMockArtifactsFolder } from './mock-artifacts-folder';
import { createMockEnvironments, defaultMockEnvironments } from './mock-environments';
import { createMockSkills, defaultMockSkills } from './mock-skills';
import { SandboxService } from '../gen/coc/v1/sandbox_pb';
import { createMockSandboxService, defaultMockSandboxes } from './mock-sandboxes';
import { applyMockProjectGroupMask, mockCreateProjectRepos } from './mock-project-groups';
import { createMockAdmin, defaultMockLogs } from './mock-admin';
import { createMockSettingService, defaultMockSettingDefinitions } from './mock-settings';
import { SettingService } from '../gen/coc/v1/setting_pb';
import { ReviewTestingService } from '../gen/coc/v1/review_testing_pb';
import { ShareService } from '../gen/coc/v1/share_pb';
import { CommentService } from '../gen/coc/v1/comment_pb';
import { createMockCommentService } from './mock-comments';
import { createMockRemoteServers, defaultMockRemoteServers } from './mock-remote-servers';
import { applyAutomationExtras, MOCK_AUTOMATION_EXTRA_PATHS, mockEventStatus, mockRefinePrompt } from './mock-automation-extras';
import { createMockTerminals } from './mock-terminals';
import { createMockVoice } from './mock-voice';
import { createMockProjectConfig } from './mock-project-config';
import { createMockProjectContext, defaultMockContext } from './mock-project-context';
import { createMockRepos, mockDiscoverRepos } from './mock-repos';
import { createMockChatList, mockUnreadCount } from './mock-chat-list';
import { createMockReviewTestingService } from './mock-review-testing';
import { createMockShareService } from './mock-shares';
import { createMockSideNotes } from './mock-side-notes';
import { QueueSchema, QueueStatsSchema } from '../gen/coc/v1/queue_pb';
import type { Timestamp } from '@bufbuild/protobuf/wkt';
import { serverRunLocation } from '../run-location';

/** One mock queue's controls (the mock keeps no waiting chats). */
class MockQueueControls {
    paused = false;
    pausedUntil?: Timestamp;
    autopilotPaused = false;
    autopilotPausedUntil?: Timestamp;
    taskDelayMinutes = 0;
    autopilotTaskDelayMinutes = 0;
    stats() {
        return create(QueueStatsSchema, {
            paused: this.paused, pausedUntil: this.pausedUntil, autopilotPaused: this.autopilotPaused, autopilotPausedUntil: this.autopilotPausedUntil,
            taskDelayMinutes: this.taskDelayMinutes, autopilotTaskDelayMinutes: this.autopilotTaskDelayMinutes,
        });
    }
}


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
    /** My Work items (WorkItemService serves only repo id `my_work`). */
    workItems?: WorkItem[];
    /** Shared decision rules (project order, follow-up routing, changes, sandbox admission). Default {@link typescriptMockCore}; `startMockCocServer` passes coc-native's proved ones. */
    core?: MockApiCore;
}

type StoreEvent = { chat?: Chat; removedChatId?: string; message?: Message; removedMessage?: Message; project?: Project; removedProjectId?: string };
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

    /** Field changes that are not activity (read, pin, rename...): `updatedAt` stays, so lists don't re-sort. */
    change(chat: Chat, changes: Partial<Chat> = {}): Chat {
        Object.assign(chat, changes);
        this.emit({ chat });
        return chat;
    }

    sentFor(key: string) { return key ? this.sent.get(key) : undefined; }
    rememberSent(key: string, value: { message: Message; chat: Chat }) { if (key) {this.sent.set(key, value);} }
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

function matches(chat: Chat, filter: { projectId: string; kinds: ChatKind[]; includeDone: boolean; allProjects: boolean; states: ChatState[]; includeArchived: boolean; pinnedOnly?: boolean }): boolean {
    return (filter.allProjects || chat.projectId === filter.projectId)
        && (filter.includeArchived || !chat.archived)
        && (!filter.pinnedOnly || chat.pinned)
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

/** The server's limits on files sent with one message. */
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Attachments as a user message keeps them: sizes filled in, bytes only for images. */
function keptAttachments(attachments: Attachment[]): Attachment[] {
    if (attachments.length > MAX_ATTACHMENTS) {throw new ConnectError(`at most ${MAX_ATTACHMENTS} attachments per message`, Code.InvalidArgument);}
    return attachments.map(a => {
        if (!a.name) {throw new ConnectError('an attachment needs a name', Code.InvalidArgument);}
        if (a.data.length > MAX_ATTACHMENT_BYTES) {throw new ConnectError(`${a.name} is over 10 MB`, Code.InvalidArgument);}
        const mimeType = a.mimeType || 'application/octet-stream';
        return create(AttachmentSchema, { name: a.name, mimeType, sizeBytes: BigInt(a.data.length), data: mimeType.startsWith('image/') ? a.data : new Uint8Array() });
    });
}

function userMessage(store: MockStore, chatId: string, text: string, attachments: Attachment[] = []): Message {
    return create(MessageSchema, {
        id: store.id('msg'), chatId, role: Role.USER, createdAt: timestampFromDate(new Date()),
        parts: text ? [{ id: 'p1', kind: { case: 'text', value: text } }] : [], attachments,
    });
}

const textOf = (m: Message) => m.parts.map(p => p.kind.case === 'text' ? p.kind.value : '').join('');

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
    message.usage = create(UsageSchema, { inputTokens: BigInt(1200 + prompt.length), outputTokens: BigInt(words.length * 2), cachedTokens: 800n, durationMs: BigInt(words.length * delayMs) });
    store.emit({ message });
    chat.contextPercent = Math.min(100, chat.contextPercent + 3);
    const text = message.parts[0].kind.case === 'text' ? message.parts[0].kind.value : '';
    store.touch(chat, { state: chat.state === ChatState.WORKING ? ChatState.IDLE : chat.state, statusLine: '', preview: text.slice(0, 120) });
}

/**
 * Git contents for every repo ListRepos lists, so GitService and FileService
 * serve the same repos: listed repos the fixtures give no contents get a
 * blank one, and fixture contents for unlisted ids are listed too.
 */
function mockReposFor(listed: Repo[], contents: Record<string, MockRepo>): Record<string, MockRepo> {
    for (const r of listed) {
        const known = contents[r.id];
        if (known) {known.rootPath ??= r.rootPath;}
        else {contents[r.id] = blankMockRepo(r.name, r.rootPath);}
    }
    for (const id of Object.keys(contents)) {
        if (!listed.some(r => r.id === id)) {listed.push(create(RepoSchema, { id, name: id, rootPath: contents[id].rootPath ?? '' }));}
    }
    return contents;
}

/** Every CoC service, implemented over one in-memory store. */
/** UpdateChat masks for chat settings, applied like the server does. */
const SETTINGS_PATHS = new Set(['metadata', 'auto_compact', 'auto_compact.paused', 'restart_resume', 'usage_limit', 'pad']);

function applyChatSettings(target: Chat, input: Chat, paths: string[], padRevision: bigint): void {
    if (paths.includes('metadata')) {
        const next: Record<string, unknown> = { ...(target.metadata ?? {}) };
        for (const [key, value] of Object.entries(input.metadata ?? {})) {
            if (['workspaceId', 'botControl', 'autoCompact'].includes(key)) {throw new ConnectError(`metadata.${key} is managed by the server`, Code.InvalidArgument);}
            if (value === null) {delete next[key];} else {next[key] = value;}
        }
        target.metadata = next as Chat['metadata'];
    }
    if (paths.includes('auto_compact')) {
        target.autoCompact = create(AutoCompactSchema, { enabled: !!input.autoCompact?.enabled, thresholdTokens: input.autoCompact?.thresholdTokens ?? 0n });
    }
    if (paths.includes('auto_compact.paused') && target.autoCompact) {target.autoCompact.pausedReason = '';}
    if (paths.includes('restart_resume')) {
        if (!target.restartResume) {throw new ConnectError('the chat has no pending restart resume', Code.FailedPrecondition);}
        target.restartResume = undefined;
    }
    if (paths.includes('usage_limit')) {
        if (!target.usageLimit) {throw new ConnectError('the chat has no pending usage-limit retry', Code.FailedPrecondition);}
        target.usageLimit = undefined;
    }
    if (paths.includes('pad')) {
        const current = target.pad ?? create(ChatPadSchema, {});
        if (padRevision !== current.revision) {throw new ConnectError('Chat Pad has changed. Reload before saving.', Code.Aborted);}
        const now = timestampFromDate(new Date());
        target.pad = create(ChatPadSchema, {
            rows: (input.pad?.rows ?? []).map((r, i) => ({ id: r.id || `row-${current.revision + 1n}-${i}`, key: r.key, value: r.value, updatedAt: now, updatedBy: 'user' })),
            note: input.pad?.note ?? '', revision: current.revision + 1n,
        });
    }
}

export function createMockServices(options: MockServiceOptions = {}) {
    const store = new MockStore(options.data ?? defaultMockData());
    const core = options.core ?? typescriptMockCore;
    const page = <T>(items: readonly T[], pageSize: number, pageToken: string) => mockPage(core, items, pageToken, pageSize > 0 ? pageSize : items.length);
    const delayMs = options.replyDelayMs ?? 60;
    const heartbeatMs = options.heartbeatMs ?? 15_000;
    const changedProject = (p: Project) => { restampProjects(p.id); store.emit({ project: p }); return p; };
    /** The saved project order (UpdateProject sort_order), as the real server keeps it. */
    let projectOrder: string[] = [];
    /** Recompute every sort_order; projects whose place moved (other than `skip`) are sent again. */
    const restampProjects = (skip?: string) => {
        sortProjectsByOrder(store.data.projects, projectOrder).forEach((p, i) => {
            if (p.sortOrder === i) {return;}
            p.sortOrder = i;
            if (p.id !== skip) {store.emit({ project: p });}
        });
    };
    restampProjects();
    const bySortOrder = (a: Project, b: Project) => a.sortOrder - b.sortOrder;
    const startedAt = timestampFromDate(new Date());
    const queues = new Map<string, MockQueueControls>();
    const mockQueue = (repoId: string) => { let q = queues.get(repoId); if (!q) {q = new MockQueueControls(); queues.set(repoId, q);} return q; };
    /** Queued messages' attachments with their bytes, for when the queue sends them. */
    const queuedAttachments = new Map<string, Attachment[]>();
    /** Replies, then sends the next queued message, as the server drains its queue. */
    const startReply = (chat: Chat, text: string) => {
        // A new turn ends any usage-limit wait, as UsageLimitRetryService does.
        if (chat.usageLimit) {store.touch(chat, { usageLimit: undefined });}
        void reply(store, chat, text, delayMs).then(() => {
            const next = chat.queued.shift();
            if (!next || !store.data.chats.includes(chat)) {return;}
            const attachments = queuedAttachments.get(next.id) ?? [];
            queuedAttachments.delete(next.id);
            const message = userMessage(store, chat.id, next.text, attachments);
            store.data.messages.push(message);
            store.emit({ message });
            if (next.mode) {chat.mode = next.mode;}
            store.touch(chat, { preview: next.text.slice(0, 120) });
            startReply(chat, next.text);
        });
    };
    /** Removes a chat's messages from `from` on, as a rewind does. */
    const rewindFrom = (chat: Chat, from: Message) => {
        const all = store.data.messages.filter(m => m.chatId === chat.id);
        const gone = all.slice(all.indexOf(from));
        store.data.messages = store.data.messages.filter(m => !gone.includes(m));
        for (const m of gone) {store.emit({ removedMessage: m });}
    };
    /** Skills named in a message must be ones the chat's repo can use. */
    const skillsOrThrow = (repoId: string, names: string[]) => {
        const known = new Set(skills.visible(repoId).filter(x => x.enabled).map(x => x.name));
        const unknown = names.filter(n => !known.has(n));
        if (unknown.length > 0) {throw new ConnectError(`unknown skill ${unknown.join(', ')}`, Code.InvalidArgument);}
    };
    const idleOrThrow = (chat: Chat) => {
        if (chat.state === ChatState.WORKING) {throw new ConnectError('the chat is working; stop it first', Code.FailedPrecondition);}
    };

    const voiceMethods = createMockVoice();
    /** The router the routes registered on, for Server.methods. */
    let served: ConnectRouter | undefined;
    const server: Partial<ServiceImpl<typeof ServerService>> = {
        async *batchReads(req, context) {
            if (!served) {throw new ConnectError('the mock is still starting', Code.Unavailable);}
            yield* runBatchReads(served, req.reads, { signal: context.signal, header: context.requestHeader });
        },
        getServer: (req) => ({ server: create(ServerSchema, { name: options.name ?? 'Mock CoC', version: 'mock', identity: 'mock-server', startedAt, apiVersion: API_VERSION, usageLimitAutoRetry: true, dataDir: '/mock/.coc', configFilePath: '/mock/.coc/config.yaml', dashboardBuild: 'mock-build', chatCount: BigInt(store.data.chats.length), commit: 'mock', features: { terminalEnabled: true }, configRevision: 1n, bindAddress: '127.0.0.1', methods: served ? servedMethods(served) : [],
            dataStats: req.readMask?.paths.includes('data_stats') ? admin.dataStats() : undefined,
            voice: req.readMask?.paths.includes('voice') ? voiceMethods.voice() : undefined, timeZone: 'UTC' }) }),
        // The mock keeps no usage history: empty aggregates.
        listTokenUsage: (req) => ({ days: [], models: [], generatedAt: timestampFromDate(new Date()), timeZone: req.timeZone }),
        listTurnPerformance: (req) => ({ groups: [], groupBy: req.groupBy.length > 0 ? req.groupBy : ['provider'], days: req.days || undefined, totalEvents: 0,
            excludedNonCompleted: 0, excludedNoFirstToken: 0, excludedNoTokenUsage: 0, generatedAt: timestampFromDate(new Date()) }),
        ...createMockTerminals(),
        ...(({ voice: _, ...methods }) => methods)(voiceMethods),
    };

    const project: ServiceImpl<typeof ProjectService> & ProjectWatches = {
        ...createMockProjectContext(defaultMockContext(store.data.projects), id => store.project(id)),
        ...createMockRepos(() => store.data.repos),
        ...createMockChatList(() => store.data.chats),
        ...createMockEnvironments(defaultMockEnvironments()),
        ...createMockArtifactsFolder(id => store.project(id)),
        getProject: (req) => ({ project: store.project(req.id) }),
        restartProjectChat: (req) => { store.project(req.projectId); return {}; },
        resetProjectChat: (req) => {
            const project = store.project(req.projectId);
            if (!project.projectChatId) {throw new ConnectError('the project chat has not started yet', Code.FailedPrecondition);}
            const chat = store.chat(project.projectChatId);
            if (chat.state === ChatState.WORKING || project.pausedAt) {throw new ConnectError('the orchestrator must be idle and the project resumed', Code.FailedPrecondition);}
            const removed = store.data.messages.filter(m => m.chatId === chat.id);
            store.data.messages = store.data.messages.filter(m => m.chatId !== chat.id);
            for (const message of removed) store.emit({ removedMessage: message });
            store.touch(chat, { preview: '' });
            return {};
        },
        getProjectUsage: (req) => { if (req.projectId) {store.project(req.projectId);} return { models: [], threads: [], uncountedServers: [] }; },
        listLinkedPlans: (req) => { store.project(req.projectId); return { plans: [] }; },
        retryLinkedPlanPart: () => { throw new ConnectError('The plan was stopped', Code.Internal); },
        deleteLinkedPlan: () => ({}),
        ...createMockProjectConfig(id => store.project(id), name => {
            const project = create(ProjectSchema, { id: store.id('proj'), name });
            store.data.projects.push(project);
            return project;
        }, project => changedProject(project)),
        createProject: (req) => {
            if (!req.name.trim()) {throw new ConnectError('name is required', Code.InvalidArgument);}
            const unknownRepo = req.repos.find(r => !req.repoIds.includes(r.id));
            if (unknownRepo) {throw new ConnectError(`repos names ${unknownRepo.id}, which is not in repo_ids`, Code.InvalidArgument);}
            if (req.runServerId && !store.data.runServerIds.includes(req.runServerId)) {
                throw new ConnectError(`unknown server ${req.runServerId}`, Code.InvalidArgument);
            }
            const repos = mockCreateProjectRepos(req.repoIds, req.repos, store.data.repos);
            const created = create(ProjectSchema, { id: store.id('proj'), name: req.name, icon: req.icon, color: req.color, repos, runServerId: req.runServerId, updatedAt: timestampFromDate(new Date()) });
            store.data.projects.push(created);
            return { project: changedProject(created) };
        },
        updateProject: (req) => {
            if (!req.project) {throw new ConnectError('project is required', Code.InvalidArgument);}
            const target = store.project(req.project.id);
            if (req.updateMask?.paths.includes('run_server_id') && !store.data.runServerIds.includes(req.project.runServerId)) {
                throw new ConnectError(`unknown server ${req.project.runServerId}`, Code.InvalidArgument);
            }
            const wasPinned = target.pinned;
            const before = clone(ProjectSchema, target);
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask names no fields', Code.InvalidArgument);}
            const handled = applyMockProjectGroupMask(target, before, req.project, paths, store.data.repos);
            applyMask(target, req.project, { ...req.updateMask!, paths: paths.filter(p => !handled.includes(p) && p !== 'sort_order') }, ['name', 'icon', 'color', 'pinned', 'archivedAt', 'instructions', 'projectChatModel', 'threadModel', 'usageLimitAutoRetry', 'runServerId', 'savedEnvironmentId']);
            if (target.pinned !== wasPinned) {
                // A pin or unpin lands the project on top of its new section.
                projectOrder = core.moveProjectToFront(sortProjectsByOrder(store.data.projects, projectOrder).map(p => p.id), target.id);
            }
            if (paths.includes('sort_order')) {
                if (req.project.sortOrder < 0) {throw new ConnectError('sort_order must be 0 or more', Code.InvalidArgument);}
                projectOrder = core.moveProjectToPlace(sortProjectsByOrder(store.data.projects, projectOrder).map(p => p.id), target.id, req.project.sortOrder);
            }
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
                () => [...store.data.projects.filter(visible).sort(bySortOrder).map(send), { event: { case: 'synced', value: true } } as WatchProjectsResponse],
                (e) => {
                    if (e.removedProjectId) {return removed(e.removedProjectId);}
                    if (!e.project) {return undefined;}
                    return visible(e.project) ? send(e.project) : removed(e.project.id);
                });
        },
        listRepos: (req) => {
            if (req.discoverPath) {return { repos: mockDiscoverRepos(store.data.repos, req.discoverPath) };}
            if (req.access && req.accessProjectId) {store.project(req.accessProjectId);}
            const all = [...store.data.repos].sort((a, b) => a.name.localeCompare(b.name));
            const picked = req.ids.length ? req.ids.flatMap(id => all.filter(r => r.id === id)) : all;
            // Mock git summary: every repo is a clean checkout of main.
            const git = (r: Repo) => create(RepoGitSchema, { isGitRepo: true, branch: 'main', upstream: 'origin/main', remoteUrl: r.remoteUrl });
            // `all`: every mock repo is a git checkout with a copyable path.
            const full = (r: Repo) => req.all ? { ...clone(RepoSchema, r), isGitRepo: true, copyPath: r.copyPath || r.rootPath } : r;
            // Badges: unread chats only (the mock keeps no Ralph sessions). Access: the
            // exclusive-writer setting is off in the mock.
            const badges = (r: Repo) => req.badges ? { ...clone(RepoSchema, r), unreadCount: mockUnreadCount(store.data.chats, r.id), ralphAwaitingInput: 0 } : r;
            return { repos: picked.map(full).map(r => req.git ? { ...clone(RepoSchema, r), git: git(r) } : r).map(badges), exclusiveWriter: false };
        },
        createRepo: (req) => {
            const rootPath = req.rootPath.trim().replace(/[\\/]+$/, '');
            if (!rootPath) {throw new ConnectError('root_path is required', Code.InvalidArgument);}
            if (!rootPath.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(rootPath)) {throw new ConnectError('root_path must be absolute', Code.InvalidArgument);}
            const known = store.data.repos.find(r => r.rootPath === rootPath);
            if (known) {return { repo: known };}
            const name = req.name.trim() || rootPath.slice(Math.max(rootPath.lastIndexOf('/'), rootPath.lastIndexOf('\\')) + 1) || rootPath;
            if (req.id && store.data.repos.some(r => r.id === req.id)) {throw new ConnectError(`repo ${req.id} already exists`, Code.AlreadyExists);}
            const repo = create(RepoSchema, { id: req.id || store.id('repo'), name, rootPath, color: req.color, remoteUrl: req.remoteUrl });
            store.data.repos.push(repo);
            repos[repo.id] = blankMockRepo(name, rootPath);
            return { repo };
        },
        deleteRepo: (req) => {
            if (!req.id) {throw new ConnectError('id is required', Code.InvalidArgument);}
            const at = store.data.repos.findIndex(r => r.id === req.id);
            if (at < 0) {throw new ConnectError(`repo ${req.id} not found`, Code.NotFound);}
            store.data.repos.splice(at, 1);
            delete repos[req.id];
            return {};
        },
        deleteProject: (req) => {
            store.project(req.id);
            store.data.projects = store.data.projects.filter(p => p.id !== req.id);
            store.emit({ removedProjectId: req.id });
            restampProjects();
            for (const chat of store.data.chats.filter(c => c.projectId === req.id)) {
                store.emit({ removedChatId: chat.id });
                store.touch(chat, { projectId: '', kind: ChatKind.CHAT, parentChatId: '' });
            }
            return {};
        },
    };

    const sideNotes = createMockSideNotes(chatId => store.data.chats.some(c => c.id === chatId));
    const chat: ServiceImpl<typeof ChatService> & ChatWatches = {
        listChats: (req) => {
            if (req.projectFeed) {
                const project = store.data.projects.find(p => p.id === req.projectId);
                return mockProjectFeed(req, project?.repos.map(r => ({ id: r.id, name: r.name })), store.data.chats);
            }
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
        createChat: (request) => {
            const { req, task } = taskChatRequest(request);
            if (!req.text.trim() && req.attachments.length === 0) {throw new ConnectError('text or an attachment is required', Code.InvalidArgument);}
            const project = req.projectId ? store.project(req.projectId) : undefined;
            skillsOrThrow(req.repoId, req.skills);
            const now = timestampFromDate(new Date());
            const kind = project && !req.repoId ? (project.projectChatId ? ChatKind.THREAD : ChatKind.PROJECT_CHAT) : ChatKind.CHAT;
            const created = create(ChatSchema, {
                id: store.id('chat'), kind, state: ChatState.IDLE, title: req.title || req.text.slice(0, 60) || req.attachments[0]?.name || 'Untitled chat',
                projectId: req.projectId, repoId: req.repoId, model: req.model, mode: req.mode || ChatMode.AUTOPILOT,
                parentChatId: kind === ChatKind.THREAD ? project?.projectChatId ?? '' : '',
                preview: req.text.slice(0, 120), createdAt: now, updatedAt: now, runLocation: serverRunLocation(MOCK_MACHINE),
            });
            if (task) {created.queue = taskQueue(created.id, task);}
            const attachments = keptAttachments(req.attachments);
            if (project && kind === ChatKind.PROJECT_CHAT) {project.projectChatId = created.id;}
            store.data.chats.push(created);
            const message = userMessage(store, created.id, req.text, attachments);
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
            const paths = req.updateMask?.paths ?? [];
            if (paths.includes('note')) {
                const notePath = req.chat.note?.path ?? '';
                if (!notePath) {throw new ConnectError('note.path is required', Code.InvalidArgument);}
                if (notePath.startsWith('/') || notePath.split(/[\\/]/).includes('..')) {throw new ConnectError('notePath must be a relative path inside the notes root', Code.InvalidArgument);}
                target.note = create(ChatNoteSchema, { path: notePath, title: req.chat.note?.title || (notePath.split('/').pop() ?? notePath).replace(/\.md$/, '') });
                if (paths.length === 1) {return { chat: store.touch(target) };}
            }
            if (paths.includes('project_id') && paths.includes('repo_id')) {throw new ConnectError('move to a project or a repo, not both', Code.InvalidArgument);}
            if (paths.includes('repo_id') && req.chat.repoId !== target.repoId) {
                const moved = create(ChatSchema, { ...clone(ChatSchema, target), id: store.id('chat'), projectId: '', kind: ChatKind.CHAT, parentChatId: '', repoId: req.chat.repoId, state: ChatState.IDLE });
                store.data.chats.push(moved);
                for (const m of store.data.messages.filter(x => x.chatId === target.id)) {store.data.messages.push(create(MessageSchema, { ...clone(MessageSchema, m), chatId: moved.id }));}
                applyMask(moved, req.chat, { $typeName: 'google.protobuf.FieldMask', paths: paths.filter(p => p !== 'repo_id' && p !== 'archived') } as FieldMask, ['title', 'pinned', 'unread', 'state', 'folderId']);
                store.touch(target, { archived: true });
                return { chat: store.touch(moved, moved.pinned ? { archived: false } : {}) };
            }
            if (paths.includes('project_id') && req.chat.projectId !== target.projectId) {
                // Like the server: a copy in the new place, and the old chat archived.
                if (req.chat.projectId) {store.project(req.chat.projectId);}
                const moved = create(ChatSchema, { ...clone(ChatSchema, target), id: store.id('chat'), projectId: req.chat.projectId,
                    kind: req.chat.projectId ? ChatKind.THREAD : ChatKind.CHAT, parentChatId: req.chat.projectId ? store.project(req.chat.projectId).projectChatId : '',
                    repoId: req.chat.projectId ? '' : target.repoId, state: ChatState.IDLE });
                store.data.chats.push(moved);
                for (const m of store.data.messages.filter(x => x.chatId === target.id)) {store.data.messages.push(create(MessageSchema, { ...clone(MessageSchema, m), chatId: moved.id }));}
                applyMask(moved, req.chat, { $typeName: 'google.protobuf.FieldMask', paths: paths.filter(p => p !== 'project_id' && p !== 'archived') } as FieldMask, ['title', 'pinned', 'unread', 'state', 'folderId']);
                store.touch(target, { archived: true });
                return { chat: store.touch(moved, moved.pinned ? { archived: false } : {}) };
            }
            applyMask(target, req.chat, { $typeName: 'google.protobuf.FieldMask', paths: paths.filter(p => !SETTINGS_PATHS.has(p)) } as FieldMask,
                ['title', 'pinned', 'unread', 'state', 'archived', 'projectId', 'folderId']);
            applyChatSettings(target, req.chat, paths, req.padRevision);
            // Like the server: a pinned chat is always visible.
            return { chat: store.change(target, paths.includes('pinned') && target.pinned ? { archived: false } : {}) };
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
            if (req.sideNotesOnly) {return { messages: sideNotes.list(req.chatId), nextPageToken: '' };}
            if (req.pinnedOnly) {
                const pinned = store.data.messages.filter(m => m.chatId === req.chatId && m.pinned)
                    .sort((a, b) => Number((b.pinnedAt?.seconds ?? 0n) - (a.pinnedAt?.seconds ?? 0n)));
                return { messages: pinned.map(m => withAttachmentRefs(listedMessage(m, req.toolOutputMaxBytes, req.keepToolNames), req.omitAttachmentData)), nextPageToken: '' };
            }
            const newestFirst = store.data.messages.filter(m => m.chatId === req.chatId).reverse();
            const { items, next } = page(newestFirst, req.pageSize, req.pageToken);
            return { messages: items.reverse().map(m => withAttachmentRefs(listedMessage(m, req.toolOutputMaxBytes, req.keepToolNames), req.omitAttachmentData)), nextPageToken: next };
        },
        getAttachment: (req) => {
            store.chat(req.chatId);
            const message = store.data.messages.find(m => m.chatId === req.chatId && m.id === req.messageId);
            if (!message) {throw new ConnectError(`message ${req.messageId} not found`, Code.NotFound);}
            const attachment = findAttachment(message, req.attachmentId);
            if (!attachment) {throw new ConnectError(`attachment ${req.attachmentId} not found`, Code.NotFound);}
            return { attachment };
        },
        sendMessage: (req) => {
            if (req.sideNote) {return { message: sideNotes.send(req) };}
            const previous = store.sentFor(req.idempotencyKey);
            if (previous) {return previous;}
            const target = store.chat(req.chatId);
            const optionImages = Array.isArray(req.options?.images) ? req.options.images.length : 0;
            if (!req.text.trim() && req.attachments.length === 0 && optionImages === 0) {throw new ConnectError('text or an attachment is required', Code.InvalidArgument);}
            skillsOrThrow(target.repoId, req.skills);
            const attachments = keptAttachments(req.attachments);
            if (req.model) {target.model = req.model;}
            // The server's routing: a running turn takes a steer, else the message waits for it.
            const working = target.state === ChatState.WORKING;
            const route = core.routeFollowUp({
                hasQueue: true, compactionPending: false, taskExists: working, taskRunning: working, taskQueued: false,
                processLive: false, changesMode: false, browserDemo: false, canSteer: true,
                immediate: req.delivery === DeliveryMode.STEER, plainWhileIdle: false, review: false, waitingInput: false,
            });
            if (route === 'buffer') {
                // Busy: wait for the running turn, like the server's queue.
                const queued = create(QueuedMessageSchema, {
                    id: store.id('queued'), text: req.text, createdAt: timestampFromDate(new Date()), mode: req.mode,
                    attachments: attachments.map(a => ({ ...a, data: new Uint8Array() })),
                });
                queuedAttachments.set(queued.id, attachments);
                target.queued.push(queued);
                const result = { message: create(MessageSchema, { id: queued.id, chatId: target.id, role: Role.USER, createdAt: queued.createdAt, parts: [{ id: 'p1', kind: { case: 'text', value: req.text } }], attachments }), chat: store.touch(target), delivery: { delivery: 'queued' } };
                store.rememberSent(req.idempotencyKey, result);
                return result;
            }
            const message = userMessage(store, target.id, req.text, attachments);
            store.data.messages.push(message);
            store.emit({ message });
            if (req.mode) {target.mode = req.mode;}
            const steered = route === 'steer';
            const result = { message, chat: store.touch(target, { preview: req.text.slice(0, 120) }), delivery: { delivery: steered ? 'steered' : 'queued' } };
            store.rememberSent(req.idempotencyKey, result);
            // A steer joins the running turn; otherwise a new turn starts.
            if (!steered) {startReply(target, req.text);}
            return result;
        },
        answerQuestion: (req) => {
            const target = store.chat(req.chatId);
            const answerText = (a: (typeof req.answers)[number]) => {
                if (a.skipped) {return '(skipped)';}
                if (a.deferred) {return a.note || '(needs more context)';}
                if (a.receipt) {return a.receipt.ok ? '(stored)' : '(not stored)';}
                if (a.yes !== undefined) {return a.yes ? 'Yes' : 'No';}
                return [...a.options, a.text].filter(Boolean).join(', ');
            };
            const answers = req.answers.length > 0
                ? req.answers.map(a => ({ id: a.questionId, text: answerText(a) }))
                : [{ id: req.questionId, text: req.answer }];
            const waiting = target.pendingQuestions.length > 0 ? target.pendingQuestions : target.pendingQuestion ? [target.pendingQuestion] : [];
            for (const a of answers) {
                if (!waiting.some(q => q.id === a.id)) {throw new ConnectError(`question ${a.id} is not waiting`, Code.FailedPrecondition);}
                if (!a.text) {throw new ConnectError(`question ${a.id} needs an answer`, Code.InvalidArgument);}
            }
            const unanswered = waiting.filter(q => !answers.some(a => a.id === q.id));
            // A batch_id answer goes to its batch as given, like the real server.
            if (unanswered.length > 0 && !req.batchId) {
                throw new ConnectError(`answer every question asked together; missing ${unanswered.map(q => q.id).join(', ')}`, Code.InvalidArgument);
            }
            for (const m of store.data.messages.filter(x => x.chatId === target.id)) {
                for (const part of m.parts) {
                    const hit = part.kind.case === 'question' ? answers.find(a => part.kind.case === 'question' && a.id === part.kind.value.id) : undefined;
                    if (hit && part.kind.case === 'question') { part.kind.value.answer = hit.text; store.emit({ message: m }); }
                }
            }
            const answered = store.touch(target, { pendingQuestion: undefined, pendingQuestions: [], unread: false });
            startReply(answered, answers.map(a => a.text).join('; '));
            return { chat: answered };
        },
        updateMessage: (req) => {
            const target = store.chat(req.message?.chatId ?? '');
            const message = store.data.messages.find(m => m.chatId === target.id && m.id === req.message?.id);
            if (!message || !req.message) {throw new ConnectError(`message ${req.message?.id ?? ''} not found`, Code.NotFound);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const unknown = paths.filter(p => p !== 'pinned' && p !== 'archived' && p !== 'text');
            if (unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            if (paths.includes('text')) {
                // Edit (or, with the same text, retry): rewind to the user message and send in its place.
                if (paths.length > 1) {throw new ConnectError('"text" is updated on its own', Code.InvalidArgument);}
                idleOrThrow(target);
                if (message.role !== Role.USER) {throw new ConnectError('only your own messages can be edited', Code.InvalidArgument);}
                const text = textOf(req.message);
                // Empty text retries a message that has only attachments (a photo).
                if (!text.trim() && message.attachments.length === 0) {throw new ConnectError('text is required', Code.InvalidArgument);}
                rewindFrom(target, message);
                const sent = userMessage(store, target.id, text, message.attachments);
                store.data.messages.push(sent);
                store.emit({ message: sent });
                const chat = store.touch(target, { preview: text.slice(0, 120), usageLimit: undefined });
                startReply(chat, text);
                return { message: sent, chat };
            }
            for (const path of paths) {
                if (path === 'pinned') {
                    message.pinned = req.message.pinned;
                    message.pinnedAt = req.message.pinned ? timestampFromDate(new Date()) : undefined;
                } else {
                    message.archived = req.message.archived;
                }
            }
            store.emit({ message });
            return { message, chat: store.touch(target) };
        },
        deleteMessage: (req) => {
            const target = store.chat(req.chatId);
            const queuedAt = target.queued.findIndex(q => q.id === req.messageId);
            if (queuedAt >= 0) {
                const [queued] = target.queued.splice(queuedAt, 1);
                return { text: queued.text, images: [], messagesRemoved: 0, chat: store.touch(target) };
            }
            if (sideNotes.delete(target.id, req.messageId)) {return { text: '', images: [], messagesRemoved: 0 };}
            idleOrThrow(target);
            const original = store.data.messages.find(m => m.chatId === target.id && m.id === req.messageId);
            if (!original) {throw new ConnectError(`message ${req.messageId} not found`, Code.NotFound);}
            if (original.role !== Role.USER) {throw new ConnectError('only your own messages can be deleted', Code.InvalidArgument);}
            const before = store.data.messages.length;
            rewindFrom(target, original);
            return { text: textOf(original), images: [], messagesRemoved: before - store.data.messages.length, chat: store.touch(target) };
        },
        forkChat: (req) => {
            const source = store.chat(req.chatId);
            const all = store.data.messages.filter(m => m.chatId === source.id);
            const end = req.messageId ? all.findIndex(m => m.id === req.messageId) : all.length - 1;
            if (end < 0 && req.messageId) {throw new ConnectError(`message ${req.messageId} not found`, Code.NotFound);}
            const now = timestampFromDate(new Date());
            const forked = create(ChatSchema, { ...clone(ChatSchema, source), id: store.id('chat'), title: `${source.title} (fork)`, state: ChatState.IDLE,
                kind: source.kind === ChatKind.PROJECT_CHAT ? ChatKind.THREAD : source.kind, parentChatId: source.kind === ChatKind.PROJECT_CHAT ? source.id : source.parentChatId,
                pinned: false, queued: [], usageLimit: undefined, pendingQuestion: undefined, pendingQuestions: [], pullRequests: [], createdAt: now, updatedAt: now });
            store.data.chats.push(forked);
            for (const m of all.slice(0, end + 1)) {store.data.messages.push(create(MessageSchema, { ...clone(MessageSchema, m), id: store.id('msg'), chatId: forked.id }));}
            store.emit({ chat: forked });
            return { chat: forked };
        },
        retryNow: (req) => {
            const target = store.chat(req.chatId);
            if (!target.usageLimit) {throw new ConnectError('the chat is not waiting for a usage limit', Code.FailedPrecondition);}
            const prompt = 'Continue where you left off.';
            const message = userMessage(store, target.id, prompt);
            store.data.messages.push(message);
            store.emit({ message });
            const chat = store.touch(target, { usageLimit: undefined, state: ChatState.IDLE, statusLine: '' });
            startReply(chat, prompt);
            return { chat };
        },
        listCommands: (req) => {
            const repoId = req.chatId ? store.chat(req.chatId).repoId : req.repoId;
            return { commands: commandsFor(skills.visible(repoId)) };
        },
        // The mock keeps no prompt index: a project's chat titles stand in for first prompts.
        listRecentPrompts: (req) => {
            if (!req.projectId) {return { prompts: [] };}
            const titles = store.data.chats.filter(c => c.projectId === req.projectId).sort(byRecent).map(c => c.title).filter(Boolean);
            return { prompts: [...new Set(titles)].slice(0, req.limit > 0 ? Math.min(req.limit, 200) : 50) };
        },
        // The mock runs no Ralph loops or dreams, so no chat groups.
        listChatGroups: () => ({ groups: [] }),
        // History-only completion: the rest of the newest earlier user prompt that starts with the prefix.
        launchTerminal: (req) => ({
            workingDirectory: req.workingDirectory || '/', provider: 'copilot', launched: false, terminal: '',
            reason: 'The mock server has no terminal.', command: 'copilot --yolo',
        }),
        // The mock machine has no Copilot CLI sessions.
        listCopilotCliSessions: () => ({ sessions: [], total: 0 }),
        importCopilotCliSession: (req) => {
            throw new ConnectError(`Copilot CLI session ${req.sessionId} has no readable history`, Code.NotFound);
        },
        completePrompt: (req) => {
            const prefix = req.prefix;
            if (prefix.trim().length < 2) {return { completion: '', source: '', historySource: '' };}
            const prompts = store.data.messages.filter(m => m.role === Role.USER)
                .map(textOf)
                .reverse();
            const hit = prompts.find(text => text.startsWith(prefix) && text.length > prefix.length);
            return hit ? { completion: hit.slice(prefix.length), source: 'history', historySource: 'initial' } : { completion: '', source: '', historySource: '' };
        },
        compactChat: (req) => {
            const target = store.chat(req.chatId);
            if (req.cancel) {throw new ConnectError('Compaction is no longer queued.', Code.FailedPrecondition);}
            idleOrThrow(target);
            const text = req.instructions.trim() ? `Compacted the conversation, focusing on: ${req.instructions.trim()}` : 'Compacted the conversation.';
            const message = create(MessageSchema, { id: store.id('msg'), chatId: target.id, role: Role.ASSISTANT, createdAt: timestampFromDate(new Date()),
                parts: [{ id: 'p1', kind: { case: 'text', value: text } }] });
            store.data.messages.push(message);
            store.emit({ message });
            return { chat: store.touch(target, { contextPercent: Math.min(target.contextPercent, 3) || 3 }), state: CompactState.COMPLETED, messagesRemoved: 2, tokensRemoved: 1000n };
        },
        // No Copilot extensions run in the mock, so no command is ever theirs.
        runCommand: (req) => {
            store.chat(req.chatId);
            if (!req.name) {throw new ConnectError('name is required', Code.InvalidArgument);}
            return { handled: false };
        },
        getQueue: (req) => {
            // The mock runs every chat at once: its queues hold nothing, only their controls.
            const queue = mockQueue(req.repoId);
            return { queue: create(QueueSchema, { repoId: req.repoId, stats: queue.stats(), }) };
        },
        updateQueue: (req) => {
            const queue = mockQueue(req.repoId);
            const paths = req.updateMask?.paths ?? [];
            const c = req.controls;
            if (paths.includes('paused')) {queue.paused = !!c?.paused; queue.pausedUntil = c?.paused ? c.pausedUntil : undefined;}
            if (paths.includes('autopilot_paused')) {queue.autopilotPaused = !!c?.autopilotPaused; queue.autopilotPausedUntil = c?.autopilotPaused ? c.autopilotPausedUntil : undefined;}
            if (paths.includes('task_delay_minutes')) {queue.taskDelayMinutes = c?.taskDelayMinutes ?? 0;}
            if (paths.includes('autopilot_task_delay_minutes')) {queue.autopilotTaskDelayMinutes = c?.autopilotTaskDelayMinutes ?? 0;}
            if (req.releaseRepoGate) {throw new ConnectError(`No active repo gate for repoId: ${req.repoId}`, Code.FailedPrecondition);}
            if (req.removePauseMarkerId) {throw new ConnectError('Pause marker not found', Code.NotFound);}
            const pauseMarkerId = req.addPauseMarker ? store.id('marker') : '';
            return { queue: create(QueueSchema, { repoId: req.repoId, stats: queue.stats() }), pauseMarkerId, cleared: 0, failed: 0 };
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
            const sendMessage = (m: Message): WatchChatResponse => { sentMessages.add(m.id); return { event: { case: 'message', value: withAttachmentRefs(limitToolOutputs(m, req.toolOutputMaxBytes, req.keepToolNames), req.omitAttachmentData) } } as WatchChatResponse; };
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
                    if (e.removedMessage?.chatId === target.id) {
                        sentMessages.delete(e.removedMessage.id);
                        return { event: { case: 'removedMessageId', value: e.removedMessage.id } } as WatchChatResponse;
                    }
                    if (e.message?.chatId !== target.id) {return undefined;}
                    if (!sentMessages.has(e.message.id) || !e.message.streaming) {return sendMessage(e.message);}
                    const part = e.message.parts[e.message.parts.length - 1];
                    return { event: { case: 'part', value: { messageId: e.message.id, part: limitPartToolOutput(part, req.toolOutputMaxBytes, req.keepToolNames) } } } as WatchChatResponse;
                });
        },
    };

    // Pairing: one open window at a time; secrets are predictable on purpose so tests can use them.
    const pairings = new Map<string, { id: string; mode: PairingMode; expiresAt: Date }>();
    const devices: (Device & { secret: string })[] = [];
    const tunnelToken = () => ({ token: `mock-token-${store.id('tok')}`, expiresAt: timestampFromDate(new Date(Date.now() + 24 * 3_600_000)) });
    const device: Partial<ServiceImpl<typeof ServerService>> = {
        createPairing: (req) => {
            if (req.mode === PairingMode.UNSPECIFIED) {throw new ConnectError('mode is required', Code.InvalidArgument);}
            if (req.mode === PairingMode.SSH && !req.sshHost.trim()) {throw new ConnectError('ssh_host is required', Code.InvalidArgument);}
            const id = store.id('pair');
            const expiresAt = new Date(Date.now() + 10 * 60_000);
            const secret = `secret-${id}`;
            pairings.set(secret, { id, mode: req.mode, expiresAt });
            const payload = create(PairingPayloadSchema, {
                version: 1, serverName: options.name ?? 'Mock CoC', serverIdentity: 'mock-server', pairingSecret: secret, expiresAt: timestampFromDate(expiresAt),
                connection: req.mode === PairingMode.SSH
                    ? { case: 'ssh', value: { host: req.sshHost, port: req.sshPort || 22, user: req.sshUser || 'mock', hostKeyFingerprints: ['SHA256:mockhostkey'], bootstrapKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', remotePort: 4100 } }
                    : req.mode === PairingMode.TAILSCALE
                    ? { case: 'tailscale', value: { url: 'http://100.64.0.1:4100' } }
                    : { case: 'tunnel', value: { url: 'https://mock-4100.example.devtunnels.ms', ...(({ token, expiresAt: e }) => ({ token, tokenExpiresAt: e }))(tunnelToken()) } },
            });
            return { pairingId: id, qrText: encodePairingQr(payload), expiresAt: timestampFromDate(expiresAt) };
        },
        deletePairing: (req) => {
            for (const [secret, p] of pairings) {if (p.id === req.pairingId) {pairings.delete(secret);}}
            return {};
        },
        createDevice: (req) => {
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
        deleteDevice: (req) => {
            const index = devices.findIndex(d => d.id === req.id);
            if (index < 0) {throw new ConnectError(`device ${req.id} not found`, Code.NotFound);}
            devices.splice(index, 1);
            return {};
        },
    };

    /** By document id, or by a bare record id (an `artifact://<id>` link), the chat's own record first. */
    const documentEntry = (id: string, chatId = '') => {
        const recordId = (f: File) => parseDocumentId(f.path)?.artifactId;
        const byRecord = store.data.documents.filter(d => recordId(d.file) === id);
        const entry = store.data.documents.find(d => d.file.path === id)
            ?? byRecord.find(d => chatId && d.file.document?.chatId === chatId) ?? byRecord[0];
        if (!entry) {throw new ConnectError(`document ${id} not found`, Code.NotFound);}
        return entry;
    };
    const inScope = (f: File, root: Root | undefined) => {
        const d = f.document;
        if (root?.name) {return d?.chatId === root.name;}
        if (root?.id) {return d?.projectId === root.id || d?.repoId === root.id;}
        return !d?.projectId && !d?.repoId;
    };
    /** FileService on artifacts roots (ROOT_KIND_ARTIFACTS), over the fixture documents. */
    const artifactFiles: Pick<ServiceImpl<typeof FileService>, 'listFiles' | 'getFile' | 'createFile' | 'updateFile' | 'runCanvas'> = {
        listFiles: (req) => {
            // The mock keeps no history: a file's only version is its latest.
            if (req.versions) {return { files: [documentEntry(req.path, req.root?.name).file] };}
            const canvasOk = (f: File) => (f.document?.kind === DocumentKind.CANVAS) === req.canvases;
            return {
                files: store.data.documents.map(d => d.file)
                    .filter(f => inScope(f, req.root) && canvasOk(f))
                    .sort((a, b) => Number((b.updatedAt?.seconds ?? 0n) - (a.updatedAt?.seconds ?? 0n))),
            };
        },
        getFile: (req) => {
            const entry = documentEntry(req.path, req.root?.name);
            if (req.revision && req.revision !== entry.file.revision) {throw new ConnectError(`version ${req.revision} not found`, Code.NotFound);}
            return { file: entry.file, content: entry.content };
        },
        updateFile: (req) => {
            const entry = documentEntry(req.path);
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const unknown = paths.find(p => p !== 'content' && p !== 'name');
            if (unknown) {throw new ConnectError(`can't update ${unknown}`, Code.InvalidArgument);}
            if (paths.includes('content') && entry.file.document?.format === 'image') {throw new ConnectError('this document can only be viewed', Code.FailedPrecondition);}
            if (req.baseRevision && req.baseRevision !== entry.file.revision) {
                throw new ConnectError(`document changed: now at revision ${entry.file.revision}`, Code.Aborted);
            }
            if (paths.includes('content')) {entry.content = req.content;}
            entry.file = create(FileSchema, {
                ...entry.file, ...(paths.includes('name') ? { name: req.file?.name ?? '' } : {}),
                revision: String(Number(entry.file.revision) + 1), updatedAt: timestampFromDate(new Date()),
                document: create(DocumentInfoSchema, { ...entry.file.document!, lastEditor: 'user' }),
            });
            return { file: entry.file };
        },
        createFile: (req) => {
            if (req.format === 'kusto') {throw new ConnectError('Kusto is turned off', Code.FailedPrecondition);}
            const root = req.root;
            const project = !!root?.id && store.data.projects.some(p => p.id === root.id);
            const file = create(FileSchema, {
                path: store.id('doc'), name: req.name || 'Untitled artifact', revision: '1', updatedAt: timestampFromDate(new Date()),
                document: {
                    kind: DocumentKind.ARTIFACT, format: 'markdown', editable: true, chatId: root?.name ?? '',
                    ...(project ? { projectId: root?.id } : { repoId: root?.id ?? '' }),
                },
            });
            store.data.documents.push({ file, content: req.content });
            return { file };
        },
        // The mock runs no Kusto and no Copilot extensions: both are always off.
        runCanvas: (req) => {
            if (req.op.case === 'kusto') {
                const entry = documentEntry(req.path);
                if (entry.file.document?.format !== 'kusto') {throw new ConnectError('only Kusto canvases run', Code.InvalidArgument);}
                throw new ConnectError('Kusto is turned off', Code.FailedPrecondition);
            }
            if (req.path) {documentEntry(req.path);} else if (!req.root?.name || req.op.case !== 'openExtension' || !req.op.value.extensionKey) {
                throw new ConnectError('path, or root.name (a chat) and extension_key, required', Code.InvalidArgument);
            }
            throw new ConnectError('Canvas extensions are turned off', Code.NotFound);
        },
    };

    const automationOf = (id: string): Automation => {
        const found = store.data.automations.find(x => x.id === id);
        if (!found) {throw new ConnectError(`automation ${id} not found`, Code.NotFound);}
        return found;
    };
    const runs = new Map<string, AutomationRun[]>();
    const inProject = (a: Automation, projectId: string, projectOnly: boolean) => a.projectId === projectId
        || (!projectOnly && !!store.data.projects.find(p => p.id === projectId)?.repos.some(r => r.id === a.repoId));
    const nextAt = (a: Automation) => a.state === AutomationState.ACTIVE && a.triggers.some(t => t.kind.case === 'cron')
        ? timestampFromDate(new Date(Date.now() + 3_600_000)) : undefined;
    // The mock server's clock is UTC, like a CoC server on ubuntu-arm.
    const clockZone = (a: Automation) => { for (const t of a.triggers) { if (t.kind.case === 'cron') {t.kind.value.timeZone = 'UTC';} } };
    const automation: ServiceImpl<typeof AutomationService> = {
        // The mock keeps no Ralph sessions: every repo lists none, and Ralph is off.
        listAutomations: (req) => (req.ralph ? { automations: [] } : { automations: store.data.automations.filter(a =>
            req.projectId ? inProject(a, req.projectId, req.projectOnly) : req.repoId ? a.repoId === req.repoId : true) }),
        getAutomation: (req) => ({ automation: automationOf(req.id), ...mockEventStatus(req.includeEvents) }),
        createAutomation: (req) => {
            if (req.ralph) {
                if (req.ralph.kind.case === 'capabilities') {return { ralph: { capabilities: { grilling: false, approvedStart: false, version: 1 } } };}
                throw new ConnectError('Ralph is disabled on the mock server', Code.FailedPrecondition);
            }
            if (!!req.projectId === !!req.repoId) {throw new ConnectError('set exactly one of project_id and repo_id', Code.InvalidArgument);}
            if (!req.automation) {throw new ConnectError('automation is required', Code.InvalidArgument);}
            if (req.refinePrompt) {
                if (!req.validateOnly) {throw new ConnectError('refine_prompt needs validate_only', Code.InvalidArgument);}
                return mockRefinePrompt(req.automation, req.refineHint);
            }
            if (!req.automation.name.trim() || !req.automation.action?.prompt.trim()) {throw new ConnectError('name and action.prompt are required', Code.InvalidArgument);}
            if (req.validateOnly) {return { automation: req.automation };}
            const created = create(AutomationSchema, {
                ...req.automation, id: store.id('auto'), projectId: req.projectId, repoId: req.repoId,
                state: req.automation.state || AutomationState.ACTIVE, createdAt: timestampFromDate(new Date()), running: false, lastRun: undefined,
            });
            clockZone(created);
            created.nextRunAt = nextAt(created);
            store.data.automations.push(created);
            return { automation: created };
        },
        updateAutomation: (req) => {
            if (!req.automation?.id) {throw new ConnectError('automation.id is required', Code.InvalidArgument);}
            const target = automationOf(req.automation.id);
            const triggers = req.updateMask?.paths.includes('triggers')
                ? [...req.automation.triggers.filter(t => t.kind.case !== 'api'), ...target.triggers.filter(t => t.kind.case === 'api')]
                : target.triggers;
            const plain = { paths: (req.updateMask?.paths ?? []).filter(p => !MOCK_AUTOMATION_EXTRA_PATHS.includes(p)) };
            applyMask(target, { ...req.automation, triggers }, plain as typeof req.updateMask, ['name', 'triggers', 'action', 'state', 'onFailureStop']);
            const { apiToken } = applyAutomationExtras(target, req);
            clockZone(target);
            target.nextRunAt = nextAt(target);
            return { automation: target, apiToken };
        },
        deleteAutomation: (req) => {
            automationOf(req.id);
            store.data.automations = store.data.automations.filter(a => a.id !== req.id);
            return {};
        },
        runAutomation: (req) => {
            const target = automationOf(req.id);
            const run = create(AutomationRunSchema, { id: store.id('run'), status: AutomationRunStatus.RUNNING, trigger: 'manual', startedAt: timestampFromDate(new Date()), summary: req.text.slice(0, 120) });
            target.running = true;
            target.lastRun = run;
            runs.set(target.id, [run, ...(runs.get(target.id) ?? [])]);
            return { automation: target, run };
        },
        listAutomationRuns: (req) => {
            const target = automationOf(req.id);
            const list = runs.get(target.id) ?? [];
            return { runs: list.length > 0 ? list : target.lastRun ? [target.lastRun] : [] };
        },
        // The mock has no dreams: no cards, and running them is NotFound.
        listDreamCards: () => ({ cards: [], automationId: '' }),
        // The mock has no cron engine: only an empty expression is refused.
        checkCronExpression: (req) => (req.expression.trim()
            ? { error: '', text: req.expression.trim(), timeZone: 'UTC' }
            : { error: 'Enter five fields: minute hour day month weekday', text: '', timeZone: 'UTC' }),
        updateDreamCard: (req) => { throw new ConnectError(`dream card ${req.card?.id ?? ''} not found`, Code.NotFound); },
    };

    const messagingState = new MockMessaging(new Date(), delayMs);
    const messaging = createMockMessagingService(messagingState);
    const repos = mockReposFor(store.data.repos, options.repos ?? defaultMockRepos());
    const projectMembers = (projectId: string) => {
        const project = store.data.projects.find(p => p.id === projectId);
        return project?.repos.map(r => ({ id: r.id, name: r.name }));
    };
    const baseFiles = createMockFileService(repos, undefined, undefined, projectMembers);
    const onArtifacts = <K extends keyof typeof artifactFiles>(k: K) => ((req: { root?: Root }, ctx: never) => (req.root?.kind === RootKind.ARTIFACTS
        ? (artifactFiles[k] as (r: unknown) => unknown)(req)
        : (baseFiles[k] as (r: unknown, c: never) => unknown)(req, ctx))) as unknown as (typeof baseFiles)[K];
    const files: ServiceImpl<typeof FileService> = {
        ...baseFiles,
        listFiles: onArtifacts('listFiles'), getFile: onArtifacts('getFile'), createFile: onArtifacts('createFile'),
        updateFile: onArtifacts('updateFile'), runCanvas: onArtifacts('runCanvas'),
    };
    const git = createMockGitService(repos, projectMembers);
    const pullRequests = createMockPullRequestService(options.pullRequests ?? defaultMockPullRequests(), core);
    const workItems = createMockWorkItemService(options.workItems ?? defaultMockWorkItems(), core);
    const skills = createMockSkills(defaultMockSkills());
    const remoteServers = createMockRemoteServers(defaultMockRemoteServers());
    const admin = createMockAdmin(defaultMockLogs());
    const sandboxes = createMockSandboxService(defaultMockSandboxes(), undefined, core.sandboxAdmission);
    const settings = createMockSettingService(defaultMockSettingDefinitions(), () => store.data.repos.map(r => r.id));
    const pluginExtensions = createMockExtensionService(defaultMockExtensions(), skills);
    const extensions = {
        ...pluginExtensions,
        ...createMockProviders(store.data.providers, store.data.defaultProvider, () => timestampDate(startedAt).toISOString(), pluginExtensions),
    };
    const comments = createMockCommentService();
    // Change signals for the `changes` Watch target, from the store's own events.
    const changes = new ServerChangeFeed();
    store.subscribe(e => {
        if (e.chat) {
            changes.notifyItems('chats', e.chat.projectId || e.chat.repoId || undefined, [e.chat.id]);
            changes.notifyIn(e.chat.projectId || e.chat.repoId || undefined, 'projects');
        } else if (e.removedChatId) {
            changes.notifyItems('chats', undefined, [e.removedChatId]);
            changes.notify('projects');
        }
        else if (e.project) {changes.notifyIn(e.project.id, 'projects', 'repos');}
        else if (e.removedProjectId) {changes.notify('projects', 'repos');}
    });
    const events = createEventService({
        heartbeatMs,
        watchChanges: (req, context) => watchChanges(changes, req, context.signal, undefined, core.changeCursor),
        watchChat: chat.watchChat,
        watchChats: chat.watchChats,
        watchMessages: createMockMessagingWatch(messagingState),
        watchProjects: project.watchProjects,
        // No file watching: a files subscription is live at once and never changes.
        watchFiles: async function* (_req, context) {
            yield { event: { case: 'synced', value: true } };
            await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        },
    });

    const routes = (router: ConnectRouter) => {
        served = router;
        // One service per line, alphabetical.
        // Writes signal their `changes` topics, as on the real server.
        router.service(AutomationService, notifyOnWrites(automation, changes, ['schedules', 'ralph', 'crons']));
        router.service(ChatService, chat);
        router.service(CommentService, notifyOnWrites(comments, changes, ['comments']));
        router.service(EventService, events);
        router.service(ExtensionService, extensions);
        router.service(FileService, files);
        router.service(GitService, notifyOnWrites(git, changes, ['git']));
        router.service(MessagingService, messaging);
        router.service(PeerService, createMockPeerService(heartbeatMs));
        router.service(ProjectService, project);
        router.service(PullRequestService, pullRequests);
        router.service(ReviewTestingService, createMockReviewTestingService());
        router.service(SandboxService, sandboxes);
        router.service(ServerService, { ...server, ...(({ dataStats: _, ...methods }) => methods)(admin), ...remoteServers, ...device });
        router.service(SettingService, notifyOnWrites(settings, changes, ['config']));
        router.service(ShareService, createMockShareService());
        router.service(WorkItemService, notifyOnWrites(workItems, changes, ['work_items']));
    };

    return { store, messaging: messagingState, routes, services: [
        AutomationService,
        ChatService,
        CommentService,
        EventService,
        ExtensionService,
        FileService,
        GitService,
        MessagingService,
        ProjectService,
        PullRequestService,
        ReviewTestingService,
        SandboxService,
        ServerService,
        SettingService,
        ShareService,
        WorkItemService,
    ] };
}
