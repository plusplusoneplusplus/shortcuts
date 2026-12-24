/**
 * `thread.run`: a sandbox host tells the server a sandbox was made for about
 * each run its chats finish, with the run's final text.
 *
 * A listing names only a chat's last run, so without this a thread that
 * finishes two runs before the project's server reads it would hand back one
 * result. The event waits in the channel's outbox while the servers are apart,
 * and events arrive in the order the runs ended. A run may be told twice
 * (after a restart); its key is the event's id, and the project's server
 * takes each key once.
 *
 * Chats in sandboxes for this server's own projects are told the same way,
 * without the channel. Which change sends which run is decided by
 * `threads.runSeen` (coc-native), which is proved to miss none.
 */

import type { AIProcess, ProcessEvent, ProcessStore } from '@plusplusoneplusplus/forge';
import { runSandboxOpSync } from '@plusplusoneplusplus/coc-native';
import type { SandboxChat, SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { getServerLogger } from '../logging/server-logger';
import type { EndedRun } from '../sandboxes/remote-project-chats';
import { isSandboxWorkspaceId, readReadySandboxRecords, readSandboxRecordByWorkspace, sandboxChats } from '../sandboxes/sandbox-service';
import { threadRunSummary } from '../sandboxes/thread-final-reply';
import type { PeerChannel } from './peer-channel';

export const THREAD_RUN = 'thread.run';

/** Longest reply or error sent; the project chat gets far less (`reports.result`). */
const TEXT_MAX = 32_000;

export interface ThreadRunPayload extends EndedRun {
    /** The project, as the receiver knows it. */
    project: string;
}

export interface ThreadRunSenderOptions {
    store: ProcessStore;
    channel?: Pick<PeerChannel, 'send'>;
    /** Takes the runs of this server's own projects. */
    local(project: string, run: EndedRun): void;
}

interface SeenRun {
    key: string;
    chat: SandboxChat;
    result?: EndedRun['result'];
}

/**
 * Host side: follow the stored changes of sandbox chats and tell each run that
 * ends. Resolves once the runs that ended before this start are told too; no
 * chat may start a run before that.
 */
export async function startThreadRuns(options: ThreadRunSenderOptions): Promise<void> {
    const { store } = options;
    /** What `threads.runSeen` keeps of each chat. */
    const kept = new Map<string, { sent: boolean }>();

    const tell = async (record: SandboxInfo, run: SeenRun) => {
        const { origin, available: _available, startup: _startup, ...sandbox } = record;
        const { server, project } = origin!;
        const cut = (text: string) => text.slice(0, TEXT_MAX);
        const result = run.result && { reply: cut(run.result.reply), ...(run.result.error ? { error: cut(run.result.error) } : {}) };
        const ended: EndedRun = { sandbox: { ...sandbox, chats: [run.chat] }, ...(result ? { result } : {}) };
        if (record.local) options.local(project!, ended);
        else await options.channel?.send(server, THREAD_RUN, { project: project!, ...ended } satisfies ThreadRunPayload, { id: `${record.id}:${run.chat.processId}:${run.key}` });
    };
    const see = async (record: SandboxInfo, process: AIProcess, reply: string | undefined) => {
        const { id, status, endTime, lastEventAt, error } = process;
        const next = runSandboxOpSync<{ kept?: { sent: boolean }; send?: SeenRun }>('threads.runSeen', {
            kept: kept.get(id), chat: sandboxChats([process])[0], process: { status, endTime, lastEventAt, error }, reply,
        });
        if (next.kept) kept.set(id, next.kept);
        else kept.delete(id);
        if (!next.send) return;
        try {
            await tell(record, next.send);
        } catch (error) {
            // Tried again at the chat's next change.
            if (next.kept) kept.set(id, { ...next.kept, sent: false });
            throw error;
        }
    };
    const onChange = async ({ type, process, turn }: ProcessEvent) => {
        if (!process) return;
        if (type === 'process-removed') {
            kept.delete(process.id);
            return;
        }
        const workspaceId = process.metadata?.workspaceId;
        if (typeof workspaceId !== 'string' || !isSandboxWorkspaceId(workspaceId)) return;
        const record = readSandboxRecordByWorkspace(store, workspaceId);
        if (record?.origin?.project) await see(record, process, turn && threadRunSummary({ conversationTurns: [turn] }));
    };
    const log = (error: unknown) => getServerLogger().child({ component: 'thread-runs' }).error({ err: error }, 'Could not tell that a thread finished a run');
    let changes: Promise<void> = Promise.resolve();
    const sequence = (work: () => Promise<void>) => {
        const next = changes.then(work);
        changes = next.catch(() => undefined);
        return next;
    };

    const previous = store.onProcessChange;
    store.onProcessChange = event => {
        previous?.(event);
        void sequence(() => onChange(event)).catch(log);
    };

    for (const record of readReadySandboxRecords(store)) {
        if (!record.origin?.project) continue;
        try {
            for (const process of await store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] })) {
                const history = process.status === 'completed' ? await store.getProcessHistory(process.id, record.workspaceId, { limit: 4 }) : undefined;
                await sequence(async () => {
                    if (!kept.has(process.id)) await see(record, process, history && threadRunSummary({ conversationTurns: history.page.turns }));
                });
            }
        } catch (error) {
            log(error);
        }
    }
    await changes;
}

export interface ThreadRunHandlerOptions {
    channel: Pick<PeerChannel, 'on'>;
    /** Puts the run in its thread's ledger; false when it can't be placed yet. */
    runEnded(project: string, run: EndedRun, from: string): boolean;
}

/** Project side: take the runs of threads on other servers. */
export function registerThreadRuns({ channel, runEnded }: ThreadRunHandlerOptions): void {
    channel.on<ThreadRunPayload>(THREAD_RUN, ({ payload, from }) => {
        const { project, sandbox, result } = payload ?? {};
        if (typeof project !== 'string' || typeof sandbox?.id !== 'string') throw new Error('malformed thread run');
        // An error keeps the event queued on its server, in order.
        if (!runEnded(project, { sandbox, ...(result ? { result } : {}) }, from)) throw new Error('the thread is still starting here');
    });
}
