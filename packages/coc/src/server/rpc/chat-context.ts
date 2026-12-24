/**
 * The parts of a `Chat` only this process knows or keeps: running commands,
 * pull request badges, where the chat runs, its place in the queue, its
 * folder, checkouts and Chat Pad. ChatService fills its own chats from here,
 * and coc-server, which reads everything else from the chat database, asks for
 * them with the `chat-context` query (see `front-events.ts`).
 */
import { create, toBinary } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ChatPadSchema, ChatSchema, ListChatsResponseSchema, sandboxRunLocation, serverRunLocation, type Chat, type RunLocation } from '@plusplusoneplusplus/coc-api';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import type { LiveStreamingTurn, ProcessStore } from '@plusplusoneplusplus/forge';
import type { ChatPad as StoredPad } from '@plusplusoneplusplus/coc-native';
import type { ChatSettingsOps } from '../processes/chat-settings-ops';
import type { ChatUpdates } from '../processes/chat-updates';
import type { QueueOps } from '../queue/queue-ops';
import { serverMachineName } from '../sandboxes/machine-name';
import { sandboxRepoIds } from '../sandboxes/sandbox-repo-ids';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace, SANDBOX_WORKSPACE_PREFIX } from '../sandboxes/sandbox-service';
import { backgroundCommandsTracker, type BackgroundCommandsTracker } from '../streaming/background-tasks-registry';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import type { ChatPullRequests } from './chat-pull-requests';
import { chatQueueOf } from './queue-rpc';

export interface ChatContextDeps {
    store: ProcessStore;
    /** Commands chats left running after their turns; the shared tracker when unset. */
    backgroundCommands?: BackgroundCommandsTracker;
    /** This server's name for Chat.run_location (its configured name or short host name). */
    machineName?: () => string;
    /** PR badges; chats carry none without it. */
    pullRequests?: Pick<ChatPullRequests, 'forChat'>;
    chatUpdates?: Pick<ChatUpdates, 'folderOf'>;
    chatSettings?: Pick<ChatSettingsOps, 'getPad'>;
    queue?: QueueOps;
    /** Whether bot-control presentation is shown (live feature flag). */
    botControlEnabled?: () => boolean;
}

type RowPart = Pick<Chat, 'pullRequests' | 'runLocation' | 'backgroundCommands'>;
type WholePart = Pick<Chat, 'folderId' | 'queue' | 'workRepoIds'>;

/** Most chats in one query. */
const MAX_CHATS = 500;

export function padOf(pad: StoredPad | undefined) {
    const ts = (value: string) => {
        const date = new Date(value);
        return value && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
    };
    return pad ? create(ChatPadSchema, {
        rows: pad.rows.map(r => ({ id: r.id, key: r.key, value: r.value, updatedAt: ts(r.updatedAt), updatedBy: r.updatedBy })),
        note: pad.note, revision: BigInt(pad.revision),
    }) : undefined;
}

export function createChatContext(deps: ChatContextDeps) {
    const { store } = deps;
    const commands = deps.backgroundCommands ?? backgroundCommandsTracker;

    /** Where a chat in this workspace runs: this server's folder, or a sandbox it hosts. */
    function runLocationOf(workspaceId: string): RunLocation {
        const machine = (deps.machineName ?? serverMachineName)();
        if (!isSandboxWorkspaceId(workspaceId)) {return serverRunLocation(machine);}
        const record = readSandboxRecordByWorkspace(store, workspaceId);
        return sandboxRunLocation({
            machine,
            sandboxId: record?.id ?? workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length),
            branch: record?.branch,
            // No record left: the sandbox was deleted.
            sandboxStatus: record?.status ?? 'removed',
        });
    }

    /** GitService repo ids of the checkouts a chat in this workspace works in. */
    async function workRepoIdsOf(workspaceId: string): Promise<string[]> {
        if (isSandboxWorkspaceId(workspaceId)) {return sandboxRepoIds(store, workspaceId);}
        if (!workspaceId || workspaceId === GLOBAL_WORKSPACE_ID || isRepoGroupWorkspaceId(workspaceId)) {return [];}
        const known = (await store.getWorkspaces()).some(w => w.id === workspaceId);
        return known ? [workspaceId] : [];
    }

    /** What every chat carries, list rows too. */
    function row(id: string, workspaceId: string): RowPart {
        return {
            pullRequests: deps.pullRequests?.forChat(id) ?? [],
            runLocation: runLocationOf(workspaceId),
            backgroundCommands: commands.get(id).map(command => ({
                $typeName: 'coc.v1.BackgroundCommand' as const, id: command.id, description: command.description ?? '', pid: command.pid,
            })),
        };
    }

    const folderOf = (id: string, workspaceId: string) => deps.chatUpdates?.folderOf(workspaceId, id) ?? '';

    /** What one chat read by its id carries beside {@link row}. */
    async function whole(id: string, workspaceId: string): Promise<WholePart> {
        return {
            folderId: folderOf(id, workspaceId),
            queue: await chatQueueOf(deps.queue, id),
            workRepoIds: await workRepoIdsOf(workspaceId),
        };
    }

    /**
     * The `chat-context` query. `chats` in the answer is a ListChatsResponse
     * (base64) with the asked chats in order, holding only these parts: a
     * list row's, with `parts: 'folder'` its folder too. `parts: 'whole'` asks
     * for all of them, and for the streaming reply (`live`, as JSON), whose
     * newest text is only here.
     */
    async function query(body: Record<string, unknown>): Promise<object | undefined> {
        const asked = body.chats as { id: string; workspaceId: string }[];
        if (!Array.isArray(asked) || asked.length > MAX_CHATS || asked.some(c => typeof c?.id !== 'string' || typeof c.workspaceId !== 'string')) {return undefined;}
        const chats: Chat[] = [];
        let live: LiveStreamingTurn | undefined;
        for (const { id, workspaceId } of asked) {
            const chat = create(ChatSchema, { id, ...row(id, workspaceId) });
            if (body.parts === 'folder') {chat.folderId = folderOf(id, workspaceId);}
            if (body.parts === 'whole') {
                live = store.getLiveStreamingTurn?.(id);
                Object.assign(chat, await whole(id, workspaceId), { pad: padOf(await deps.chatSettings?.getPad(id)) });
            }
            chats.push(chat);
        }
        return {
            chats: Buffer.from(toBinary(ListChatsResponseSchema, create(ListChatsResponseSchema, { chats }))).toString('base64'),
            // Chats with a command still running, and when each streaming chat last produced output.
            running: commands.processIds(),
            lastOutput: store.lastOutputTimes?.() ?? {},
            botControl: deps.botControlEnabled?.() === true,
            // As text, which keeps the order of the fields.
            ...(live ? { live: JSON.stringify(live) } : {}),
        };
    }

    return { running: (id: string) => commands.get(id).length > 0, row, whole, query };
}
