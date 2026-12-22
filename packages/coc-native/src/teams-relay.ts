/**
 * The Teams answer relay's records (which requests it took on, what each
 * channel thread continues) and the sending of answers part by part; also the
 * Messages view's settings.
 *
 * Synchronous: a record is on disk when its call returns. Behavior and file
 * formats are pinned to the server TypeScript this replaced by
 * `rust/core/tests/teams_relay.rs`. There is no JavaScript fallback.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const EXPORTS = [
    'NativeTeamsReceipts', 'teamsRequestOutcome', 'readTeamsChatSettings', 'saveTeamsChatSettings',
    'teamsStoreConversationId', 'teamsChatIdFromStore', 'isSameTeamsUser',
] as const;

type NativeRelayAddon = Pick<typeof Bindings, typeof EXPORTS[number]>;

let checked: unknown;

function native(): NativeRelayAddon {
    const addon = loadNativeAddon() as unknown;
    if (addon !== checked) {
        const candidate = addon as NativeRelayAddon | null;
        if (!candidate || !EXPORTS.every(name => typeof candidate[name] === 'function')) {
            throw new NativeAddonLoadError(
                `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Teams relay capability.\n` +
                    'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
            );
        }
        checked = addon;
    }
    return addon as NativeRelayAddon;
}

export type TeamsReceiptStatus = 'admitting' | 'awaiting' | 'retryable' | 'sending' | 'delivered' | 'ambiguous' | 'failed';

/** One Teams request and the chat that answers it. */
export interface TeamsReceipt {
    /** Names the receipt in calls to {@link TeamsReceiptStore}. */
    file: string;
    workspaceId: string;
    teamId: string;
    channelId: string;
    messageId: string;
    rootId: string;
    taskId: string;
    processId: string;
    /** The follow-up's own turn; a request that started its chat has none. */
    requestId?: string;
    admissionOnly?: true;
    releaseState?: 'releasing' | 'released';
    terminalStatus?: 'completed' | 'failed' | 'cancelled';
    status: TeamsReceiptStatus;
}

/** A message in a channel, or the thread it opened. */
export type TeamsChannelMessage = Bindings.NativeTeamsMessageRef;

/** What a thread's replies continue. */
export type TeamsThreadChat = Bindings.NativeTeamsThreadChat;

export type TeamsAdmission = Bindings.NativeTeamsAdmission;

/** What to do next with an answer: say where it came from, send `text`, or stop. */
export type TeamsAnswerStep =
    | { kind: 'source' }
    | { kind: 'send'; text: string }
    | { kind: 'done' }
    | { kind: 'stopped'; text: string };

export type TeamsRequestOutcome = 'wait' | 'answer' | 'failed' | 'cancelled';

function receipt(row: Bindings.NativeTeamsReceipt | null | undefined): TeamsReceipt | undefined {
    return row ? { ...JSON.parse(row.value) as Omit<TeamsReceipt, 'file'>, file: row.file } : undefined;
}

/** The Teams answer relay's receipts, thread selections and found threads. */
export class TeamsReceiptStore {
    private readonly rows: Bindings.NativeTeamsReceipts;

    constructor(dataDir: string) {
        this.rows = new (native().NativeTeamsReceipts)(dataDir);
    }

    /** Reads every saved record. Throws on malformed or contradicting ones. */
    load(workspaceIds: string[]): void { this.rows.load(workspaceIds, Date.now()); }

    get(file: string): TeamsReceipt | undefined { return receipt(this.rows.get(file)); }

    setStatus(file: string, status: TeamsReceiptStatus): void { this.rows.setStatus(file, status); }

    /** Saves the task an admitted follow-up runs as. */
    setTask(file: string, taskId: string): void { this.rows.setTask(file, taskId); }

    // Threads

    threadRoots(teamId: string, channelId: string): string[] { return this.rows.threadRoots(teamId, channelId); }

    foundRoot(root: TeamsChannelMessage): void { this.rows.foundRoot(root); }

    thread(root: TeamsChannelMessage): TeamsThreadChat | undefined { return this.rows.thread(root) ?? undefined; }

    /** Selects what a thread's replies continue; `commandId` is the message that asked for it. */
    select(root: TeamsChannelMessage, chat: { workspaceId: string; processId: string | null; taskId?: string }, commandId?: string): void {
        this.rows.select(root, chat.workspaceId, chat.processId, chat.taskId, commandId, Date.now());
    }

    hasCommand(root: TeamsChannelMessage, messageId: string): boolean { return this.rows.hasCommand(root, messageId); }

    recordCommand(root: TeamsChannelMessage, messageId: string): void { this.rows.recordCommand(root, messageId); }

    // Messages

    /** Whether a message has a receipt; `admittedOnly` asks for one that counts even while answers are off. */
    hasMessage(message: TeamsChannelMessage, admittedOnly: boolean): boolean { return this.rows.hasMessage(message, admittedOnly); }

    taskOf(message: TeamsChannelMessage): string | undefined { return this.rows.taskOf(message) ?? undefined; }

    isOwnReply(root: TeamsChannelMessage, messageId: string, text: string): boolean { return this.rows.isOwnReply(root, messageId, text); }

    /** Whether a reply created at `at` was already read. */
    hasSeen(root: TeamsChannelMessage, messageId: string, at: number): boolean { return this.rows.hasSeen(root, messageId, at); }

    recordSeen(root: TeamsChannelMessage, messageId: string, at: number): void { this.rows.recordSeen(root, messageId, at); }

    recordSent(root: TeamsChannelMessage, messageId: string): void { this.rows.recordSent(root, messageId); }

    // Admission

    /** Takes on a request: its new receipt's `file`, or the task its message was taken on as before. */
    admit(request: TeamsAdmission): { file: string } | { duplicateOf: string } {
        const { file, duplicateOf } = this.rows.admit(request, Date.now());
        return file ? { file } : { duplicateOf: duplicateOf ?? '' };
    }

    /** Forgets a refused request, so its message may be retried. */
    discard(file: string): void { this.rows.discard(file); }

    acknowledgeTask(taskId: string): void { this.rows.acknowledgeTask(taskId); }

    /** Marks a message's request as accepted and returns its tasks. */
    acknowledgeMessage(message: TeamsChannelMessage): string[] { return this.rows.acknowledgeMessage(message); }

    /** Receipts a stopped server left while admitting a request or sending an answer. */
    unsettled(): TeamsReceipt[] { return this.rows.unsettled().map(row => receipt(row)!); }

    /** The request that starts the chat named by a task or process id. */
    starting(teamId: string, channelId: string, id: string): TeamsReceipt | undefined {
        return receipt(this.rows.starting(teamId, channelId, id));
    }

    /** The request whose turn asks an `ask_user` question. */
    asking(processId: string, requestId: string): TeamsReceipt | undefined { return receipt(this.rows.asking(processId, requestId)); }

    // Answers

    /** Saves how a task ended on the requests it answers. */
    taskEnded(task: Bindings.NativeTeamsEndedTask): void { this.rows.taskEnded(task); }

    /**
     * Receipts whose answer may be sent now, for one task or all. Each is
     * read when it is reached, so it reflects what the caller did meanwhile.
     */
    *due(taskId?: string): Generator<TeamsReceipt> {
        for (let cursor = 0; ;) {
            const next = this.rows.nextDue(cursor, taskId, Date.now());
            if (!next) return;
            cursor = next.cursor;
            yield receipt(next.receipt)!;
        }
    }

    tasksOf(processId: string): string[] { return this.rows.tasksOf(processId); }

    /** When the next refused send is due. */
    nextRetry(): number | undefined { return this.rows.nextRetry() ?? undefined; }

    /** Starts or resumes an answer. Run one attempt per receipt at a time, closed with {@link endAnswer}. */
    startAnswer(file: string, text: string, source?: string): TeamsAnswerStep {
        return this.rows.startAnswer(file, text, source) as TeamsAnswerStep;
    }

    /** The next part, saved as being sent. */
    nextPart(file: string, source?: string): TeamsAnswerStep { return this.rows.nextPart(file, source) as TeamsAnswerStep; }

    /** Teams took the part. False when `messageId` doesn't prove it, which leaves the answer ambiguous. */
    partSent(file: string, messageId: string): boolean { return this.rows.partSent(file, messageId, Date.now()); }

    /** Teams refused the part. Returns whether it is tried again. */
    partRefused(file: string, retryAfterMs?: number): boolean { return this.rows.partRefused(file, retryAfterMs, Date.now()); }

    endAnswer(file: string): void { this.rows.endAnswer(file); }

    // Release

    fileOf(workspaceId: string, message: TeamsChannelMessage): string | undefined { return this.rows.fileOf(workspaceId, message) ?? undefined; }

    /** Whether giving up the chat's binding has started and not finished. */
    releasing(workspaceId: string, processId: string): boolean { return this.rows.releasing(workspaceId, processId); }

    /** One unfinished release per chat. */
    unreleased(): TeamsReceipt[] { return this.rows.unreleased().map(row => receipt(row)!); }

    /** What giving up a receipt's binding takes: nothing, only it, or the chat, started by task `origin`. */
    release(file: string): { kind: 'done' | 'shared' | 'last'; origin?: string } | undefined {
        return (this.rows.release(file) ?? undefined) as { kind: 'done' | 'shared' | 'last'; origin?: string } | undefined;
    }

    setRelease(file: string, state: 'releasing' | 'released'): void { this.rows.setRelease(file, state); }
}

/** What to tell a thread about its request; `wait` while that is not settled or not provable. */
export function teamsRequestOutcome(state: Bindings.NativeTeamsRequestState): TeamsRequestOutcome {
    return native().teamsRequestOutcome(state) as TeamsRequestOutcome;
}

/** The Messages view's settings. */
export interface TeamsChatSettings {
    /** Group chat alerts: `all`, `mentionsAndReplies` (default) or `off`. */
    groups: 'all' | 'mentionsAndReplies' | 'off';
    doNotDisturb: boolean;
    muted: string[];
    /** The account whose chats the local store last held, so they show before Teams answers. */
    storeAccount?: { provider: string; userId: string };
}

/** Reads the settings; what is missing or unreadable is at its default. */
export function readTeamsChatSettings(file: string): TeamsChatSettings {
    return native().readTeamsChatSettings(file) as TeamsChatSettings;
}

export function saveTeamsChatSettings(file: string, settings: TeamsChatSettings): void {
    native().saveTeamsChatSettings(file, settings);
}

/** The local message store's id for a Teams chat. */
export function storeConversationId(chatId: string): string { return native().teamsStoreConversationId(chatId); }

/** The Teams chat a store id names; `undefined` for channels, threads and malformed ids. */
export function chatIdFromStore(conversationId: string): string | undefined {
    return native().teamsChatIdFromStore(conversationId) ?? undefined;
}

/** Whether two ids name the same Teams user; a store's may carry a prefix such as `8:orgid:`. */
export function isSameTeamsUser(a: string, b: string): boolean { return native().isSameTeamsUser(a, b); }
