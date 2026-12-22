/** Cross-workspace local topic browsing and chat-scoped selection snapshots. */
import { toQueueProcessId, type AIProcess, type ProcessStore, type QueuedTask } from '@plusplusoneplusplus/forge';
import { readAutomationTurnSource } from '../processes/automation-turn-source';
import {
    formatLocalTopics, pickLocalTopics, readTopicTarget, type ChatTextFormat, type ChatTopicRef,
} from '@plusplusoneplusplus/coc-native';

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;

export type LocalTopic = Pick<AIProcess, 'id' | 'title' | 'customTitle' | 'promptPreview' | 'startTime' | 'lastEventAt' | 'pinnedAt' | 'metadata'> & { status: string };
export interface LocalTopicQueue { getAll(): QueuedTask[] }

/** Only real first-turn chats have a new conversation identity. */
export function queuedChatTask(task: QueuedTask | undefined, workspaceId?: string): QueuedTask | undefined {
    if (!task || task.type !== 'chat' || task.payload?.kind !== 'chat'
        || !['queued', 'running'].includes(task.status) || task.payload.processId !== undefined
        || typeof task.repoId !== 'string' || task.payload.workspaceId !== task.repoId
        || (workspaceId !== undefined && task.repoId !== workspaceId)
        || (task.processId !== undefined && task.processId !== toQueueProcessId(task.id))
        || typeof task.payload.prompt !== 'string' || !task.payload.prompt.trim()) return undefined;
    const context = task.payload.context as Record<string, unknown> | undefined;
    if (readAutomationTurnSource(context)) return undefined;
    return task;
}

export function queuedChatTopic(task: QueuedTask): LocalTopic {
    return { id: toQueueProcessId(task.id), status: task.status,
        title: typeof task.payload.customTitle === 'string' ? task.payload.customTitle : task.displayName ?? String(task.payload.prompt),
        promptPreview: String(task.payload.prompt), startTime: new Date(task.createdAt),
        metadata: { type: 'chat', workspaceId: task.repoId } };
}

type Workspace = { id: string; name?: string };
export interface LocalTopicSlot {
    get(): readonly ChatTopicRef[] | undefined;
    set(refs: ChatTopicRef[]): void;
}

/** Separate instances per connector; keys retain the connector's chat/thread boundary. */
export class LocalTopicMemory {
    private readonly chats = new Map<string, ChatTopicRef[]>();
    slot(key: string): LocalTopicSlot {
        return {
            get: () => this.chats.get(key),
            set: refs => {
                this.chats.delete(key);
                this.chats.set(key, refs);
            },
        };
    }
}

const workspaceOf = (topic: LocalTopic) => String(topic.metadata?.workspaceId);

/** Scan bounded, conversation-free pages: the store's first page cannot determine pin priority. */
export async function listLocalTopics(
    store: Pick<ProcessStore, 'getAllProcesses'>, workspaces: readonly Workspace[], now: number, queue?: LocalTopicQueue,
): Promise<LocalTopic[]> {
    if (!workspaces.length) return [];
    const ids = workspaces.map(ws => ws.id);
    const pick = (topics: LocalTopic[]) => pickLocalTopics(topics, workspaceOf, ids, now);
    const queued = new Map((queue?.getAll() ?? []).filter(task => queuedChatTask(task)).map(task => {
        const topic = queuedChatTopic(task);
        return [JSON.stringify([task.repoId, topic.id]), topic] as const;
    }));
    let best: LocalTopic[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = await store.getAllProcesses({
            since: new Date(now - DAY_MS), limit: PAGE_SIZE, offset,
            exclude: ['conversation', 'toolCalls'],
        });
        for (const topic of page) queued.delete(JSON.stringify([topic.metadata?.workspaceId, topic.id]));
        best = pick([...best, ...page]);
        if (page.length < PAGE_SIZE) return pick([...best, ...queued.values()]);
    }
}

export async function localTopicsReply(
    store: Pick<ProcessStore, 'getAllProcesses'>, workspaces: readonly Workspace[], slot: LocalTopicSlot | undefined,
    format: ChatTextFormat, current: (workspaceId: string) => string | null | undefined,
    now: number, verbose?: boolean, prefix = '', queue?: LocalTopicQueue,
): Promise<string> {
    const topics = await listLocalTopics(store, workspaces, now, queue);
    slot?.set(topics.map(topic => ({ workspaceId: workspaceOf(topic), processId: topic.id })));
    const rows = topics.map(topic => {
        const workspaceId = workspaceOf(topic);
        return {
            topic, workspaceId, repo: workspaces.find(ws => ws.id === workspaceId)?.name ?? workspaceId,
            current: current(workspaceId) === topic.id,
        };
    });
    return formatLocalTopics(rows, format, { verbose, prefix, now });
}

/** Numbers refer to the last displayed list; ids may also target older accessible chats. */
export async function resolveLocalTopic(
    store: Pick<ProcessStore, 'getAllProcesses' | 'getProcess'>, workspaces: readonly Workspace[],
    slot: LocalTopicSlot | undefined, arg: string, now: number, queue?: LocalTopicQueue,
): Promise<LocalTopic | undefined> {
    const target = readTopicTarget(arg, workspaces.map(ws => ws.id));
    let refs: readonly ChatTopicRef[];
    if (typeof target === 'number') {
        refs = slot?.get() ?? (await listLocalTopics(store, workspaces, now, queue))
            .map(topic => ({ workspaceId: workspaceOf(topic), processId: topic.id }));
        refs = refs.slice(target - 1, target);
    } else {
        refs = target;
    }
    const matches: LocalTopic[] = [];
    for (const ref of refs) {
        if (!workspaces.some(ws => ws.id === ref.workspaceId)) continue;
        const topic = await store.getProcess(ref.processId, ref.workspaceId);
        if (topic?.metadata?.workspaceId === ref.workspaceId) matches.push(topic);
        else if (!topic) {
            const task = queue?.getAll().find(task => toQueueProcessId(task.id) === ref.processId
                && queuedChatTask(task, ref.workspaceId));
            if (task) matches.push(queuedChatTopic(task));
            else {
                // The task may have started during the saved-process read.
                const started = await store.getProcess(ref.processId, ref.workspaceId);
                if (started?.metadata?.workspaceId === ref.workspaceId) matches.push(started);
            }
        }
    }
    return matches.length === 1 ? matches[0] : undefined;
}
