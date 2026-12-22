import { DECISION_ID_PREFIX, decisionMessage, settleDecision, updateDecisions } from '../llm-tools/decision-tools';
import { backgroundCommandsTracker, type BackgroundCommandsTracker } from '../streaming/background-tasks-registry';
import * as fs from 'fs';
import { notifyOnWrites, WatchReads, WATCH_RESYNC_MS, type ChangeFeed } from './change-feed';
import type { ChatActivityWatch } from './chat-activity';
import type { LaunchChatTerminal } from '../processes/process-resume-handler';
import type { CopilotCliSessionOps } from '../copilot-cli-sessions';
import { create, equals, type JsonObject } from '@bufbuild/protobuf';
import { projectAccessOf, type ProjectAccessApproval } from '../workspaces/project-access';
import { answeredQuestionsOf, askUserAnswersOf, withAskUserAnswers, type AskUserAnswerNote } from '../llm-tools/ask-user-answers';
import { stripInjectedUserBlocks } from '../executors/title-generator';
import { attachedFileBlocks, chatDisplayTitle, latestChecklist, parseThreadResultPayload, stripAttachedFileBlocks, THREAD_RESULT_PREFIX, threadResultEntries, type AttachedFileBlock } from '@plusplusoneplusplus/coc-native';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    commandsFor, MessageView,
    AttachmentSchema, AutoCompactSchema, ChatNoteSchema, ChatPadSchema, CompactState, RestartResumeSchema, ChatKind, ChatMode, ChatSchema, ChatSearchResultSchema, ChatService, ChatState, DeliveryMode, MessageSchema, ModelChoiceSchema, PartSchema,
    PartUpdateSchema, QueuedMessageSchema, QuestionSchema, ContextKind, Role, ToolCallStatus, UsageLimitSchema, UsageSchema,
    snippetAround, snippetFromMarked, limitToolOutputs, listedMessage, limitPartToolOutput, withAttachmentRefs, findAttachment, attachmentIdOf,
    addToolMeanings, threadResultFromJson, ChecklistItemStatus, ChecklistSchema,
    commandCompactionPart, isCompactionResultTurn, providerCompactionPart, sandboxRunLocation, serverRunLocation,
    type Answer, type Attachment, type Chat, type RunLocation, type ChatSearchResult, type ListChatsRequest, type Message, type ModelChoice, type Part, type Question, type QueuedMessage, type QueueTask, type UsageLimit,
    type ChatWatches, type WatchChatResponse, type WatchChatsResponse,
} from '@plusplusoneplusplus/coc-api';
import { ERROR_CODE_HEADER, HTTP_STATUS_HEADER } from '@plusplusoneplusplus/coc-api';
import { connectCodeForStatus } from './api-error';
import type { ChatMessageOps } from '../processes/chat-message-ops';
import { readUsageLimitRetryState } from '@plusplusoneplusplus/coc-native';
import { plainChatFailure, readRestartResumeState } from '@plusplusoneplusplus/coc-native';
import { readAutoCompact } from '../processes/auto-compact';
import { cancelThreadResolveRequest } from '../processes/thread-auto-resolve';
import { PadConflictError, type ChatSettingsOps } from '../processes/chat-settings-ops';
import type { ChatPad as StoredPad } from '../pad/pad-store';
import { APIError } from '../errors';
import { getProcessInfo, isQueueProcessId, toQueueProcessId, toTaskId, type AIProcess, type ConversationTurn, type PendingAskUserQuestion, type ProcessHead, type ProcessIndexEntry, type ProcessStore, type ToolCall } from '@plusplusoneplusplus/forge';
import { GLOBAL_WORKSPACE_ID } from '../workspaces/global-workspace';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace, SANDBOX_WORKSPACE_PREFIX } from '../sandboxes/sandbox-service';
import { serverMachineName } from '../sandboxes/machine-name';
import { sandboxRepoIds } from '../sandboxes/sandbox-repo-ids';
import { isRepoGroupWorkspaceId, readRepoGroup, type RepoGroupFile } from '../workspaces/repo-group-workspace';
import type { ChatPullRequests } from './chat-pull-requests';
import { ChatUpdateError, type ChatUpdates } from '../processes/chat-updates';
import type { ChatActions } from '../processes/chat-actions';
import type { SkillOps } from '../skills/skill-ops';
import type { ChatReadOps } from '../processes/chat-read-ops';
import { createChatReadRpc } from './chat-reads';
import type { QueueOps } from '../queue/queue-ops';
import { chatQueueOf, getQueue, isChatQueuePath, queueCall, queueTaskIdOf, updateChatQueue, updateQueue } from './queue-rpc';
import { queueTaskFromRow } from './queue-messages';
import type { RepoChatHistoryOps } from '../processes/repo-chat-history-ops';
import { historyItemDetail, pinnedEntryDetail } from './chat-list-detail';
import { listChatGroups, listRecentPrompts, type ChatGroupSource, type RecentPromptsStore } from './chat-groups';
import type { PromptSuggestionOps } from '../processes/prompt-suggestion-ops';
import type { AskUserAnswerRequest, TurnActions } from '../processes/turn-actions-ops';
import type { SideNoteOps } from '../processes/chat-sidenotes/side-note-ops';
import { sideNoteMessages } from './side-notes';

import type { CanvasExtensionOps } from '../canvas-extensions/canvas-extension-ops';
import type { ProjectActivityOps } from '../workspaces/project-activity-ops';
import { projectChatFeedAnswer } from './project-chat-feed';
import { openAskUserCount } from '../llm-tools/ask-user-resume';
import { chatDetailToProto, chatCompactionToProto } from './chat-detail';
import { hasStrayedSteer, steerSections } from './steer-sections';
import { checkUpdateMask, continuePage, offsetOf, slicePage } from './paging';
export interface ChatServiceDeps {
    /** Commands chats left running after their turns; the shared tracker when unset. */
    backgroundCommands?: BackgroundCommandsTracker;
    /** Delay before the startup search warm-up; negative turns it off (tests). Default 15 s. */
    searchWarmupMs?: number;
    dataDir: string;
    store: ProcessStore;
    /** This server's name for Chat.run_location (its configured name or short host name). */
    machineName?: () => string;
    /** Least time between two re-reads of a watch stream, ms. Default 1000. */
    pollMs?: number;
    /** Change signals: WatchChats re-reads only after a chats change (plus a slow resync). Without it, it re-reads every pollMs. */
    changes?: ChangeFeed;
    /** Idle time before a stream sends a heartbeat, ms. Default 15000. */
    heartbeatMs?: number;
    /** Shortest gap between WatchChat's live-text updates while a reply streams (default 100 ms). */
    liveIntervalMs?: number;
    /** Copilot extension slash commands (RunCommand); every command is unhandled without it. */
    canvasExtensions?: Pick<CanvasExtensionOps, 'runCommand'>;
    /** PR badges; chats carry none without it. */
    pullRequests?: Pick<ChatPullRequests, 'forChat' | 'refresh'>;
    /** Pin, archive, resolve, folder and move writes for UpdateChat; UpdateChat is Unimplemented without it. */
    chatUpdates?: ChatUpdates;
    /** Fork, queued-message delete and usage-limit retry; those RPCs are Unimplemented without it. */
    chatActions?: ChatActions;
    /** Rename, metadata, delete, stop, compaction, auto-compact, Chat Pad and pending resumes; those are Unimplemented without it. */
    chatSettings?: ChatSettingsOps;
    /** Skills for ListCommands; it lists only the built-in commands without it. */
    skills?: Pick<SkillOps, 'list'>;
    /** Full-record reads (CHAT_VIEW_FULL, MESSAGE_VIEW_FULL, all_workspaces, messages_only); those requests are Unimplemented without it. */
    reads?: ChatReadOps;
    /** Queue reads and controls for GetQueue, UpdateQueue and UpdateChat's queue.* paths; those are Unimplemented without it. */
    queue?: QueueOps;
    /** One repo's chat list (ListChats repo_id) and full chat deletes; ListChats repo_id is Unimplemented without it. */
    repoChatHistory?: RepoChatHistoryOps;
    /** Run groups for ListChatGroups; none listed without it. */
    chatGroups?: ChatGroupSource;
    /** Inline prompt completion for CompletePrompt; it answers no completion without it. */
    promptSuggestions?: PromptSuggestionOps;
    /** Pin, archive, rewind and question answers; UpdateMessage, DeleteMessage and AnswerQuestion are Unimplemented without it. */
    turnActions?: TurnActions;
    /** Live activity streams (WatchChat with `activity`); Unimplemented without it. */
    activity?: ChatActivityWatch;
    /** Fresh CLI sessions in a terminal (LaunchTerminal); Unimplemented without it. */
    chatTerminal?: LaunchChatTerminal;
    /** Copilot CLI session list and import; those RPCs are Unimplemented without it. */
    copilotCliSessions?: CopilotCliSessionOps;
    /** Quick Ask side-notes and answers; the RPCs answer Unimplemented without it. */
    sideNotes?: SideNoteOps;
    /** Follow-up message and note retarget ops; SendMessage and UpdateChat "note" are Unimplemented without it. */
    messages?: ChatMessageOps;
    /** Projects' aggregated chat feed (ListChats project_feed); Unimplemented without it. */
    projectActivity?: Pick<ProjectActivityOps, 'chatFeed'>;
}

const UPDATE_ERROR_CODES: Record<ChatUpdateError['status'], Code> = { 400: Code.InvalidArgument, 404: Code.NotFound, 409: Code.FailedPrecondition };

type Filter = { projectId: string; kinds: ChatKind[]; states?: ChatState[]; includeDone: boolean; allProjects: boolean; includeArchived?: boolean; pinnedOnly?: boolean; includeDetail?: boolean };

const MODE_NAMES: Record<ChatMode, string | undefined> = {
    [ChatMode.UNSPECIFIED]: undefined, [ChatMode.ASK]: 'ask', [ChatMode.AUTOPILOT]: 'autopilot', [ChatMode.RALPH]: 'ralph',
};
const MODES: Record<string, ChatMode> = { ask: ChatMode.ASK, autopilot: ChatMode.AUTOPILOT, ralph: ChatMode.RALPH };
const modeOf = (value: unknown) => (typeof value === 'string' && MODES[value]) || ChatMode.UNSPECIFIED;

/** The server's limits on files sent with one message (core/attachment-utils). */
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Attachments in the REST wire form, `{name, mimeType, size, dataUrl}`. */
export function attachmentsPayload(attachments: Attachment[]): { name: string; mimeType: string; size: number; dataUrl: string }[] {
    if (attachments.length > MAX_ATTACHMENTS) {throw new ConnectError(`at most ${MAX_ATTACHMENTS} attachments per message`, Code.InvalidArgument);}
    return attachments.map(a => {
        if (!a.name) {throw new ConnectError('an attachment needs a name', Code.InvalidArgument);}
        if (a.data.length > MAX_ATTACHMENT_BYTES) {throw new ConnectError(`${a.name} is over 10 MB`, Code.InvalidArgument);}
        const mimeType = a.mimeType || 'application/octet-stream';
        return { name: a.name, mimeType, size: a.data.length, dataUrl: `data:${mimeType};base64,${Buffer.from(a.data).toString('base64')}` };
    });
}

/** An image a user turn stored as a data URL. */
function imageAttachment(dataUrl: string, index: number): Attachment | undefined {
    const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl);
    if (!match) {return undefined;}
    const data = match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]));
    const ext = match[1].split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'img';
    return create(AttachmentSchema, { name: `image-${index + 1}.${ext}`, mimeType: match[1], sizeBytes: BigInt(data.length), data: new Uint8Array(data) });
}

/** A file block's attachment: name, type and size (bytes come from GetAttachment). */
function fileBlockAttachment(block: AttachedFileBlock): Attachment {
    const size = block.size >= 0 ? block.size : Buffer.byteLength(block.content);
    // Blocks from before the type was recorded were text files.
    return create(AttachmentSchema, { name: block.name, mimeType: block.type || 'text/plain', sizeBytes: BigInt(size) });
}

/** A user turn's attachments: every image, then every other file, in the order sent. */
function turnAttachments(turn: ConversationTurn): Attachment[] {
    if (turn.role !== 'user') {return [];}
    const images = (turn.images ?? []).map(imageAttachment).filter((a): a is Attachment => !!a);
    return [...images, ...attachedFileBlocks(turn.content).map(fileBlockAttachment)];
}

/** The bytes of a non-image file a user turn carried: the inlined text, or the saved file. */
function fileBlockData(turn: ConversationTurn, fileIndex: number): Uint8Array | undefined {
    const block = attachedFileBlocks(turn.content)[fileIndex];
    if (!block) {return undefined;}
    if (!block.path) {return new Uint8Array(Buffer.from(block.content, 'utf8'));}
    try {
        const stat = fs.statSync(block.path);
        return stat.isFile() && stat.size <= MAX_ATTACHMENT_BYTES ? new Uint8Array(fs.readFileSync(block.path)) : undefined;
    } catch {
        return undefined;
    }
}

/** A user message's parts: one text part, or none for an attachments-only message. */
/** The `<attached_file>` blocks at the end of a stored prompt, with their leading blank line; '' when there are none. */
function attachedFilesTail(content: string): string {
    return attachedFileBlocks(content).length > 0 ? content.slice(stripAttachedFileBlocks(content).length) : '';
}

const textParts = (text: string) => text ? [{ id: 'text-1', kind: { case: 'text' as const, value: text } }] : [];

/** The turn a message comes from; `t<n>.<k>` is a later section of turn n's reply (split at a steer). */
function turnIndexOf(messageId: string): number | undefined {
    const match = /^t(\d+)(?:\.\d+)?$/.exec(messageId);
    return match ? Number(match[1]) : undefined;
}

/** A message's text parts, joined: what UpdateMessage "text" sends. */
function messageText(message: Message): string {
    return message.parts.map(p => (p.kind.case === 'text' ? p.kind.value : '')).join('');
}

function queuedOf(process: AIProcess | undefined): QueuedMessage[] {
    return (process?.pendingMessages ?? []).map(m => create(QueuedMessageSchema, {
        id: m.id, text: stripInjectedUserBlocks(m.content), createdAt: ts(m.createdAt), mode: modeOf(m.mode),
        // Names, types and sizes only: the bytes stay with the queued message until it is sent.
        attachments: [
            ...(m.images ?? []).map(imageAttachment).filter((a): a is Attachment => !!a).map(a => ({ ...a, data: new Uint8Array() })),
            ...(m.fileAttachmentMeta ?? []).filter(f => f.category !== 'image')
                .map(f => create(AttachmentSchema, { name: f.name, mimeType: f.mimeType, sizeBytes: BigInt(Math.max(0, Math.round(f.size))) })),
        ],
    }));
}

function usageLimitOf(process: AIProcess | undefined): UsageLimit | undefined {
    const state = readUsageLimitRetryState(process?.metadata as Record<string, unknown> | undefined);
    if (!state) {return undefined;}
    return create(UsageLimitSchema, {
        resetsAt: ts(state.resetsAt), retryAt: ts(state.firesAt), attempt: state.attempt,
        message: process?.error || 'Usage limit reached',
    });
}

function contextPercentOf(process: AIProcess | undefined): number {
    const usage = process?.cumulativeTokenUsage;
    if (!usage?.tokenLimit || !usage.currentTokens) {return 0;}
    return Math.max(0, Math.min(100, Math.round(usage.currentTokens / usage.tokenLimit * 100)));
}

function autoCompactOf(process: AIProcess | undefined) {
    const state = readAutoCompact(process?.metadata);
    if (!state) {return undefined;}
    return create(AutoCompactSchema, {
        enabled: state.enabled, thresholdTokens: BigInt(state.thresholdTokens), pausedReason: state.paused?.reason ?? '',
        lastOutcome: state.lastResult?.outcome ?? '', lastAt: ts(state.lastResult?.at), lastError: state.lastResult?.error ?? '',
    });
}

function restartResumeOf(process: AIProcess | undefined) {
    const state = readRestartResumeState(process?.metadata as Record<string, unknown> | undefined);
    return state && !state.fired ? create(RestartResumeSchema, { resumeAt: ts(state.firesAt) }) : undefined;
}

/** Metadata as JSON (dates become strings), without the private bot-control binding. */
function metadataOf(process: AIProcess | undefined) {
    if (!process?.metadata) {return undefined;}
    const { botControl: _private, ...rest } = process.metadata as Record<string, unknown>;
    return JSON.parse(JSON.stringify(rest));
}

/** A Notes chat's note (metadata notePath / noteTitle). */
function noteOf(process: AIProcess | undefined) {
    const path = process?.metadata?.notePath;
    if (typeof path !== 'string' || !path) {return undefined;}
    const title = process?.metadata?.noteTitle;
    return create(ChatNoteSchema, { path, title: typeof title === 'string' ? title : '' });
}

function padOf(pad: StoredPad | undefined) {
    return pad ? create(ChatPadSchema, {
        rows: pad.rows.map(r => ({ id: r.id, key: r.key, value: r.value, updatedAt: ts(r.updatedAt), updatedBy: r.updatedBy })),
        note: pad.note, revision: BigInt(pad.revision),
    }) : undefined;
}

/** REST-era status codes of the settings ops, as Connect codes. */
function settingsError(error: unknown): unknown {
    if (error instanceof PadConflictError) {return new ConnectError(error.message, Code.Aborted);}
    if (error instanceof APIError) {
        const code = error.statusCode === 404 ? Code.NotFound : error.statusCode === 400 ? Code.InvalidArgument
            : error.statusCode === 409 || error.statusCode === 422 ? Code.FailedPrecondition : Code.Internal;
        // The REST-era error code (e.g. CONVERSATION_NOT_IDLE) rides along for clients that word errors by it.
        return new ConnectError(error.message, code, error.code ? { [ERROR_CODE_HEADER]: error.code } : undefined);
    }
    return error;
}

const PAGE_SIZE = 20;
/** Ids per summaries read, well under SQLite's bound-parameter limit. */
const SUMMARY_ID_CHUNK = 500;
/** The store pages at most 200 turns; bigger asks are clamped, not refused. */
const MAX_PAGE_SIZE = 200;
/** How many turns past a page ListMessages reads back to find the reply a steered message on it went into. */
const STEER_LOOKBACK = 64;

const ts = (value: string | Date | undefined) => {
    if (!value) {return undefined;}
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

function workspaceFor(projectId: string): string {
    return projectId || GLOBAL_WORKSPACE_ID;
}

/** A chat's state, with the Projects look's rules: a question waits on you, finished chats past their resolve mark are done. */
/**
 * Whether a chat list drops this chat for certain, judged from its head
 * columns alone: archived or unpinned where those are filtered out, or DONE
 * when done chats are hidden. Mirrors {@link chatState}'s DONE rule, and
 * keeps any chat whose metadata could change its state (a waiting question,
 * its own resolution mark).
 */
export function headIsListedOut(head: ProcessHead, group: RepoGroupFile | undefined, filter: { includeArchived?: boolean; pinnedOnly?: boolean; includeDone: boolean }, runsCommands = false): boolean {
    if (head.archived && !filter.includeArchived) {return true;}
    if (filter.pinnedOnly && !head.pinnedAt) {return true;}
    if (filter.includeDone || head.hasOpenMarks || runsCommands) {return false;}
    if (head.status === 'running' || head.status === 'cancelling' || head.status === 'queued') {return false;}
    const mark = group?.threadMarks?.[head.id];
    const cutoff = mark ? (mark.resolved ? mark.at : undefined) : group?.adoptedAt;
    if (!cutoff) {return false;}
    const activity = (head.lastEventAt ?? head.startTime).getTime();
    const cutoffMs = Date.parse(cutoff);
    return Number.isFinite(activity) && Number.isFinite(cutoffMs) && activity <= cutoffMs;
}

/** `runsCommands`: a command the chat's agent started still runs after its turn ended. */
function chatState(entry: ProcessIndexEntry, group: RepoGroupFile | undefined, runsCommands = false): ChatState {
    if ((entry.pendingAskUserCount ?? 0) > 0 || (entry.openDecisionCount ?? 0) > 0) {return ChatState.NEEDS_YOU;}
    if (runsCommands) {return ChatState.WORKING;}
    switch (entry.status) {
        case 'running': case 'cancelling': case 'queued': return ChatState.WORKING;
        default: break;
    }
    const mark = entry.resolution ?? group?.threadMarks?.[entry.id];
    const cutoff = mark ? (mark.resolved ? mark.at : undefined) : group?.adoptedAt;
    const activity = Date.parse(entry.activityAt ?? entry.endTime ?? entry.startTime);
    if (cutoff && (!Number.isFinite(activity) || activity <= Date.parse(cutoff))) {return ChatState.DONE;}
    return entry.status === 'failed' ? ChatState.FAILED : ChatState.IDLE;
}

/** The chat's model: what it was started or last switched with, else what its latest turn ran on. */
function modelOf(process: Pick<AIProcess, 'metadata' | 'conversationTurns'> | undefined): ModelChoice | undefined {
    const meta = (process?.metadata ?? {}) as Record<string, unknown>;
    const lastRun = [...(process?.conversationTurns ?? [])].reverse().find(t => t.model || t.provider);
    const provider = (typeof meta.provider === 'string' && meta.provider) || lastRun?.provider || '';
    const model = (typeof meta.model === 'string' && meta.model) || lastRun?.model || '';
    const effort = typeof meta.reasoningEffort === 'string' ? meta.reasoningEffort : '';
    return provider || model ? create(ModelChoiceSchema, { provider, model, effort }) : undefined;
}

const ACCESS_KIND = { folder: ContextKind.FOLDER, github: ContextKind.GITHUB, ado: ContextKind.ADO, git: ContextKind.GIT } as const;

/** What a project access card asks to add. */
function projectAccessPart(approval: ProjectAccessApproval | undefined) {
    return approval ? { projectAccess: {
        kind: ACCESS_KIND[approval.item], name: approval.name, location: approval.location, machine: approval.machine ?? '',
        branch: approval.branch ?? '', readOnly: approval.readOnly, projectName: approval.projectName,
    } } : {};
}

function questionOf(q: PendingAskUserQuestion): Question {
    const sensitive = q.type === 'sensitive-input';
    const options = sensitive ? [] : q.type === 'yes-no' || q.type === 'confirm'
        ? ['Yes', 'No']
        : (q.options ?? []).map(o => o.label || o.value);
    return create(QuestionSchema, {
        id: q.questionId,
        text: sensitive ? `${q.question}\n\nOpen this question in the desktop app.` : q.question,
        options,
        recommended: q.type === 'select' || q.type === 'multi-select' ? q.recommended ?? -1 : -1,
        allowText: !sensitive && (q.type === 'text' || q.type === 'textarea' || options.length === 0),
        multiple: q.type === 'multi-select',
        ...projectAccessPart(projectAccessOf(q)),
    });
}

/** An answer in the form ask-user-response takes for this question's type. */
function answerValue(question: PendingAskUserQuestion, picked: string[], text: string): string | string[] {
    const valueOf = (label: string) => question.options?.find(o => o.label === label || o.value === label)?.value ?? label;
    if (question.type === 'yes-no' || question.type === 'confirm') {
        const said = picked[0] ?? text;
        return /^y(es)?$/i.test(said) ? 'yes' : /^no?$/i.test(said) ? 'no' : said;
    }
    if (question.type === 'multi-select') {
        const values = [...picked.map(valueOf), ...(text ? [text] : [])];
        if (values.length === 0) {throw new ConnectError(`question ${question.questionId} needs an answer`, Code.InvalidArgument);}
        return values;
    }
    const answer = picked.length > 0 ? valueOf(picked[0]) : valueOf(text);
    if (!answer) {throw new ConnectError(`question ${question.questionId} needs an answer`, Code.InvalidArgument);}
    return answer;
}

/** An Answer as the ask-user ops take it, field for field (AnswerQuestion with batch_id). */
function rawAnswer(a: Answer, question?: PendingAskUserQuestion): AskUserAnswerRequest {
    const answer = a.yes !== undefined ? a.yes
        : a.options.length > 1 || (a.options.length > 0 && question?.type === 'multi-select') ? a.options
        : a.options.length === 1 ? a.options[0]
        : a.text || undefined;
    return {
        questionId: a.questionId,
        ...(answer !== undefined && !a.skipped && !a.deferred && !a.receipt ? { answer } : {}),
        ...(a.skipped ? { skipped: true } : {}),
        ...(a.deferred ? { deferred: true } : {}),
        ...(a.reason ? { reason: a.reason } : {}),
        ...(a.note ? { note: a.note } : {}),
        ...(a.receipt ? { receipt: a.receipt.ok ? { ok: true, count: a.receipt.count } : { ok: false, reason: a.receipt.reason } } : {}),
    };
}

function toolStatus(call: ToolCall): ToolCallStatus {
    switch (call.status) {
        case 'completed': return ToolCallStatus.SUCCEEDED;
        case 'failed': return ToolCallStatus.FAILED;
        default: return ToolCallStatus.RUNNING;
    }
}

function toolPart(call: ToolCall): Part {
    const args = call.args ?? {};
    const title = ['description', 'path', 'filePath', 'file_path', 'command', 'pattern', 'query', 'url']
        .map(k => args[k]).find((v): v is string => typeof v === 'string' && v.length > 0) ?? '';
    let input = '';
    try { input = JSON.stringify(args); } catch { /* unserializable args */ }
    return create(PartSchema, {
        id: `tool-${call.id}`,
        kind: { case: 'toolCall', value: { name: call.name, title: title.slice(0, 200), inputJson: input, output: call.error ?? call.result ?? '', status: toolStatus(call) } },
    });
}

type Rec = Record<string, unknown>;
const recordOf = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : undefined);

/** The latest /compact run, from the process metadata or the summaries index. */
function compactionRecordOf(entry: ProcessIndexEntry, process?: AIProcess): Rec | undefined {
    return recordOf(recordOf(process?.metadata)?.compaction) ?? recordOf((entry as unknown as Rec).compaction);
}

/** Turns a transcript shows: real turns, plus /compact results (as compaction messages). */
function shownAsMessage(turn: ConversationTurn): boolean {
    return !turn.displayOnly || isCompactionResultTurn(turn);
}

/** A timeline time as a part's `createdAt`; unset for missing times, which older rows store as the epoch. */
function producedAt(value: Date | string | undefined): Timestamp | undefined {
    const at = ts(value);
    return at && at.seconds > 0n ? at : undefined;
}

/**
 * When an assistant reply started: its first timeline entry's time. A stored
 * turn's own `timestamp` is when it was last written (the end of the reply, or
 * the latest streaming flush), so it is only the last resort; a turn without
 * a timeline falls back to `startHint` (the prompt it answers) first.
 */
function replyStartedAt(turn: ConversationTurn, startHint?: Date | string): Date | string | undefined {
    let earliest: number | undefined;
    let earliestValue: Date | string | undefined;
    for (const item of turn.timeline ?? []) {
        const ms = item.timestamp ? new Date(item.timestamp).getTime() : NaN;
        if (Number.isFinite(ms) && ms > 0 && (earliest === undefined || ms < earliest)) {
            earliest = ms;
            earliestValue = item.timestamp;
        }
    }
    return earliestValue ?? startHint ?? turn.timestamp;
}

/**
 * The turns as messages, in order. A message steered into a running reply sits
 * where it arrived: the reply is split around it (see `steerSections`). An
 * assistant turn without a timeline (older stored replies) takes the user turn
 * before it as its start time. Assistant messages with nothing in them (an
 * empty streaming placeholder left behind) are left out.
 */
export function turnsToMessages(
    chatId: string, turns: ConversationTurn[], questions: PendingAskUserQuestion[] = [], shown: (turn: ConversationTurn) => boolean = () => true,
    answers: readonly AskUserAnswerNote[] = [],
): Message[] {
    const previous = new Map(turns.map((turn, i) => [turn.turnIndex, i > 0 ? turns[i - 1] : undefined]));
    const messages: Message[] = [];
    let before: ConversationTurn | undefined;
    for (const section of steerSections(turns.filter(shown))) {
        const { turn } = section;
        // A section after a steer starts from the steered message; otherwise from the turn before.
        const prompt = section.continued ? before : previous.get(turn.turnIndex);
        before = turn;
        const message = turnToMessage(chatId, turn, section.last ? questions : [], prompt?.role === 'user' ? prompt.timestamp : undefined, answers);
        message.id = section.id;
        if (message.role === Role.ASSISTANT && message.parts.length === 0 && !message.streaming) {continue;}
        messages.push(message);
    }
    return messages;
}

/** The thread results a turn the server posted carries; none for a message a person or another chat wrote. */
function threadResultsOf(turn: ConversationTurn) {
    if (turn.role !== 'user' || turn.turnSource?.source === 'chat' || !turn.content?.includes(THREAD_RESULT_PREFIX)) {return [];}
    const payload = parseThreadResultPayload(turn.content);
    return payload ? threadResultEntries(payload).map(threadResultFromJson) : [threadResultFromJson({})];
}

/** The tools an AI keeps its checklist with. */
const CHECKLIST_TOOL = /(?:^|__|-)(?:update_checklist|TodoWrite|todo_list|update_todos|TaskCreate|TaskUpdate)$/;
const CHECKLIST_STATUS = { done: ChecklistItemStatus.DONE, in_progress: ChecklistItemStatus.IN_PROGRESS, pending: ChecklistItemStatus.PENDING };

/** The chat's current checklist. Only checklist calls are handed on: a page of turns can hold megabytes of tool output. */
function checklistOf(turns: readonly ConversationTurn[]) {
    let found = false;
    const keeps = (call: ToolCall | undefined) => {
        const kept = !!call && CHECKLIST_TOOL.test(call.name);
        found ||= kept;
        return kept;
    };
    const calls = turns.map(turn => ({
        role: turn.role, timeline: (turn.timeline ?? []).filter(item => keeps(item.toolCall)).map(({ toolCall }) => ({ toolCall })),
        toolCalls: turn.timeline?.some(item => item.toolCall) ? [] : (turn.toolCalls ?? []).filter(keeps),
    }));
    const list = found ? latestChecklist(calls) : null;
    return list ? create(ChecklistSchema, { title: list.title ?? '', items: list.steps.map(step => ({ text: step.text, status: CHECKLIST_STATUS[step.status] })) }) : undefined;
}

/**
 * A conversation turn as a message: text and tool calls in timeline order, with stable part ids.
 * An assistant message's `createdAt` is when the reply started and each part's
 * `createdAt` when that part was produced (its first chunk, a tool call's start).
 */
export function turnToMessage(
    chatId: string, stored: ConversationTurn, questions: PendingAskUserQuestion[] = [], startHint?: Date | string, answers: readonly AskUserAnswerNote[] = [],
): Message {
    // Answered posted cards keep their place, with the answers (see ask-user-answers).
    const turn = withAskUserAnswers(stored, answers);
    const parts: Part[] = [];
    const toolIndex = new Map<string, number>();
    const callArgs = new Map<string, Record<string, unknown>>();
    let textCount = 0;
    const addText = (text: string, at?: Date | string) => {
        const last = parts[parts.length - 1];
        if (last?.kind.case === 'text') {
            last.kind.value += text;
        } else if (text) {
            parts.push(create(PartSchema, { id: `text-${++textCount}`, kind: { case: 'text', value: text }, createdAt: producedAt(at) }));
        }
    };
    const timeline = turn.role === 'assistant' ? turn.timeline ?? [] : [];
    if (timeline.length > 0) {
        for (const item of timeline) {
            if (item.type === 'content' && item.content) {
                addText(plainChatFailure(item.content), item.timestamp);
            } else if (item.type === 'compaction' && item.compaction) {
                const part = providerCompactionPart(item.compaction, item.timestamp);
                const at = parts.findIndex(p => p.id === part.id);
                // The compaction keeps the time it started; later phases update it in place.
                part.createdAt = (at < 0 ? undefined : parts[at].createdAt) ?? producedAt(item.timestamp);
                if (at < 0) {parts.push(part);} else {parts[at] = part;}
            } else if (item.toolCall && (item.type === 'tool-start' || item.type === 'tool-complete' || item.type === 'tool-failed')) {
                const at = toolIndex.get(item.toolCall.id);
                // Copilot's finished rows carry no arguments: keep the ones the call started with.
                const startArgs = at === undefined ? undefined : callArgs.get(item.toolCall.id);
                const empty = !item.toolCall.args || Object.keys(item.toolCall.args).length === 0;
                const call = empty && startArgs ? { ...item.toolCall, args: startArgs } : item.toolCall;
                if (!empty) {callArgs.set(item.toolCall.id, item.toolCall.args);}
                const part = toolPart(call);
                if (at === undefined) {
                    // A call's time is when it started, kept when its finished row replaces it.
                    part.createdAt = producedAt(item.toolCall.startTime) ?? producedAt(item.timestamp);
                    toolIndex.set(item.toolCall.id, parts.length);
                    parts.push(part);
                } else {
                    part.createdAt = parts[at].createdAt ?? producedAt(item.toolCall.startTime) ?? producedAt(item.timestamp);
                    parts[at] = part;
                }
            }
        }
    } else if (isCompactionResultTurn(turn)) {
        parts.push(commandCompactionPart(turn));
    } else {
        addText(turn.role === 'user' ? stripInjectedUserBlocks(turn.content ?? '') : plainChatFailure(turn.content ?? ''));
    }
    const open = new Set<string>();
    for (const q of questions.filter(x => x.turnIndex === turn.turnIndex)) {
        open.add(q.questionId);
        parts.push(create(PartSchema, { id: `question-${q.questionId}`, kind: { case: 'question', value: questionOf(q) } }));
    }
    if (turn !== stored) {
        const calls = turn.timeline?.length ? turn.timeline.flatMap(item => item.toolCall ? [item.toolCall] : []) : turn.toolCalls ?? [];
        const args = new Map<string, typeof calls[number]['args']>();
        for (const call of calls) {
            // A call can have a start row and a finished one. The answers are on the finished row, which may lack its args.
            if (Object.keys(call.args ?? {}).length > 0) {args.set(call.id, call.args);}
            for (const q of answeredQuestionsOf({ ...call, args: args.get(call.id) ?? call.args })) {
                if (open.has(q.questionId)) {continue;}
                open.add(q.questionId);
                parts.push(create(PartSchema, { id: `question-${q.questionId}`, kind: { case: 'question', value: create(QuestionSchema, {
                    id: q.questionId, text: q.question, options: q.options, recommended: -1,
                    allowText: q.type !== 'yes-no' && q.type !== 'confirm' && q.type !== 'select' && q.type !== 'multi-select',
                    answer: q.answer, multiple: q.multiple, ...projectAccessPart(q.projectAccess),
                }) } }));
            }
        }
    }
    if (turn.role === 'assistant') {
        addToolMeanings(parts, new Set((turn.timeline ?? []).flatMap(item => item.toolCall?.approvalOutcome === 'deny' ? [`tool-${item.toolCall.id}`] : [])));
    }
    const usage = turn.role === 'assistant' && turn.tokenUsage ? create(UsageSchema, {
        inputTokens: BigInt(Math.round(turn.tokenUsage.inputTokens ?? 0)), outputTokens: BigInt(Math.round(turn.tokenUsage.outputTokens ?? 0)),
        cachedTokens: BigInt(Math.round(turn.tokenUsage.cacheReadTokens ?? 0)), durationMs: BigInt(Math.round(turn.tokenUsage.duration ?? 0)),
    }) : undefined;
    return create(MessageSchema, {
        id: `t${turn.turnIndex}`,
        chatId,
        role: turn.role === 'user' ? Role.USER : Role.ASSISTANT,
        parts,
        createdAt: ts(turn.role === 'assistant' ? replyStartedAt(turn, startHint) : turn.timestamp),
        streaming: turn.streaming === true,
        attachments: turnAttachments(turn),
        usage,
        relatedChat: turn.role === 'user' && turn.turnSource?.source === 'chat' && turn.turnSource.chatId
            ? { chatId: turn.turnSource.chatId, title: turn.turnSource.title ?? '', role: turn.turnSource.role === 'orchestrator' ? 'from_project_chat' : 'from_thread' }
            : undefined,
        threadResults: threadResultsOf(turn),
    });
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/**
 * Wakes a watch loop when the process streams output. `wait(ms)` resolves after
 * `ms`, on abort, or at once if output arrived since the last wait.
 */
export function liveOutputWaker(store: Pick<ProcessStore, 'onProcessOutput'>, processId: string, signal: AbortSignal) {
    let pending = false;
    let wake: (() => void) | undefined;
    // A completed run drops the process's emitter, so the next turn's output goes
    // to a new one: subscribe again before the next wait.
    let stale = false;
    // Stores without an output bus (test doubles) just fall back to the timer.
    const subscribe = () => typeof store.onProcessOutput !== 'function' ? () => {} : store.onProcessOutput(processId, event => {
        if (event.type === 'complete') {stale = true;}
        if (event.type !== 'chunk') {return;}
        pending = true;
        wake?.();
    });
    let unsubscribe = subscribe();
    return {
        async wait(ms: number): Promise<void> {
            if (stale) {
                stale = false;
                unsubscribe();
                unsubscribe = subscribe();
            }
            if (!pending && ms > 0) {
                await new Promise<void>(resolve => {
                    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); wake = undefined; resolve(); };
                    const timer = setTimeout(done, ms);
                    wake = done;
                    signal.addEventListener('abort', done, { once: true });
                });
            }
            pending = false;
        },
        close: () => unsubscribe(),
    };
}

/** A process as the summaries index would list it, built from the process itself. */
export function entryOf(p: AIProcess): ProcessIndexEntry {
    const meta = (p.metadata ?? {}) as { workspaceId?: string; threadResolution?: { resolved: boolean; at: string } };
    const lastEventAt = p.lastEventAt?.toISOString();
    return {
        id: p.id, workspaceId: meta.workspaceId ?? '', status: p.status, type: p.type,
        startTime: p.startTime.toISOString(), endTime: p.endTime?.toISOString(), promptPreview: p.promptPreview, parentProcessId: p.parentProcessId,
        title: p.title, customTitle: p.customTitle, lastMessagePreview: p.lastMessagePreview, pinnedAt: p.pinnedAt, archived: p.archived,
        lastEventAt, activityAt: lastEventAt ?? p.startTime.toISOString(),
        ...(meta.threadResolution ? { resolution: meta.threadResolution } : {}),
        pendingAskUserCount: openAskUserCount(p),
    };
}

/**
 * ChatService over CoC processes. Global chats live in the global workspace,
 * a project's chats in its group workspace: the orchestrator is the project
 * chat and every other chat there is a thread. Reads come from the process
 * store; writes call this server's REST routes.
 */
export function registerChatService(router: ConnectRouter, deps: ChatServiceDeps): ServiceImpl<typeof ChatService> & ChatWatches {
    const { dataDir, store } = deps;
    const backgroundCommands = deps.backgroundCommands ?? backgroundCommandsTracker;
    const pollMs = deps.pollMs ?? 1000;
    const heartbeatMs = deps.heartbeatMs ?? 15_000;
    const liveIntervalMs = deps.liveIntervalMs ?? 100;
    /** A send the server accepted; its answer is built apart from it. */
    interface AcceptedSend { delivery: JsonObject; turnIndex?: number; before: Set<string> }
    /**
     * Recent SendMessage results by chat and idempotency key, so a retry doesn't send twice. The entry
     * exists while the delivery runs (an overlapping retry waits for it) and after the answer failed
     * (a retry only builds the answer again). A failed delivery removes it, so a retry really sends.
     */
    const recentSends = new Map<string, { accepted: Promise<AcceptedSend>; response?: { message?: Message; chat?: Chat; delivery: JsonObject } }>();
    const sideNotes = sideNoteMessages(deps.sideNotes);

    /**
     * The summaries a chat list can show. Where the store lists heads, chats
     * the filter certainly drops are skipped before any summary is read: a
     * project's list otherwise read and parsed every one of its chats
     * (4,000+ on a big project) to show the few that aren't done.
     */
    async function listedSummaries(workspaceId: string, filter: Filter): Promise<ProcessIndexEntry[]> {
        if (filter.includeDone && !filter.pinnedOnly && store.getProcessSummaries) {
            return (await store.getProcessSummaries({
                workspaceId,
                ...(!filter.includeArchived ? { archived: false } : {}),
            })).entries;
        }
        if (!store.listProcessHeads || !store.getProcessSummaries) {return summaries(workspaceId);}
        const heads = await store.listProcessHeads({ workspaceId });
        const group = groupOf(workspaceId);
        const ids = heads.filter(head => !headIsListedOut(head, group, filter, backgroundCommands.get(head.id).length > 0)).map(head => head.id);
        if (ids.length === heads.length) {return summaries(workspaceId);}
        const entries: ProcessIndexEntry[] = [];
        for (let i = 0; i < ids.length; i += SUMMARY_ID_CHUNK) {
            entries.push(...(await store.getProcessSummaries({ workspaceId, ids: ids.slice(i, i + SUMMARY_ID_CHUNK) })).entries);
        }
        return entries;
    }

    async function summaries(workspaceId?: string): Promise<ProcessIndexEntry[]> {
        if (store.getProcessSummaries) {
            return (await store.getProcessSummaries(workspaceId ? { workspaceId } : undefined)).entries;
        }
        const all = await store.getAllProcesses(workspaceId ? { workspaceId } : undefined);
        return all.map(entryOf);
    }

    /** A workspace's read state (chat id → seen stamp), or undefined when the store keeps none. */
    function seenMapOf(workspaceId: string, cache?: Map<string, Record<string, string> | undefined>): Record<string, string> | undefined {
        if (cache?.has(workspaceId)) {return cache.get(workspaceId);}
        const read = (store as { getSeenMap?: (workspaceId: string) => Record<string, string> }).getSeenMap;
        let map: Record<string, string> | undefined;
        try { map = read?.call(store, workspaceId); } catch { map = undefined; }
        cache?.set(workspaceId, map);
        return map;
    }

    /**
     * `seen`: the chat's seen stamp; omitted, it is read from the store. The rule
     * the web list and unread badges use: a finished chat is read once its
     * seen stamp is its end time.
     */
    function toChat(entry: ProcessIndexEntry, group: RepoGroupFile | undefined, process?: AIProcess, seen?: { at: string | undefined }): Chat {
        const projectId = isRepoGroupWorkspaceId(entry.workspaceId) ? entry.workspaceId : '';
        const isProjectChat = !!projectId && group?.orchestratorProcessId === entry.id;
        const kind = !projectId ? ChatKind.CHAT : isProjectChat ? ChatKind.PROJECT_CHAT : ChatKind.THREAD;
        const parent = kind === ChatKind.THREAD ? entry.parentProcessId || group?.orchestratorProcessId || '' : '';
        const pending = process?.pendingAskUser?.[0];
        // Questions asked together share a batch; only the first waiting batch can be answered.
        const batch = pending ? (process?.pendingAskUser ?? []).filter(q => q.batchId === pending.batchId) : [];
        const commands = backgroundCommands.get(entry.id);
        return create(ChatSchema, {
            id: entry.id,
            kind,
            state: chatState(entry, group, commands.length > 0),
            title: isProjectChat && group && !entry.customTitle ? `${group.name} project chat` : chatDisplayTitle(entry) || 'Untitled chat',
            projectId,
            parentChatId: parent,
            repoId: !projectId && entry.workspaceId !== GLOBAL_WORKSPACE_ID ? entry.workspaceId : '',
            model: modelOf(process),
            pinned: !!entry.pinnedAt,
            preview: stripInjectedUserBlocks(entry.lastMessagePreview ?? '').slice(0, 200),
            createdAt: ts(entry.startTime),
            updatedAt: ts(entry.activityAt ?? entry.lastEventAt ?? entry.endTime ?? entry.startTime),
            pendingQuestion: pending ? questionOf(pending) : undefined,
            pendingQuestions: batch.map(questionOf),
            pullRequests: deps.pullRequests?.forChat(entry.id) ?? [],
            archived: !!entry.archived,
            mode: modeOf((process?.metadata as { mode?: unknown } | undefined)?.mode),
            queued: queuedOf(process),
            usageLimit: usageLimitOf(process),
            contextPercent: contextPercentOf(process),
            runLocation: runLocationOf(entry.workspaceId),
            compaction: chatCompactionToProto(compactionRecordOf(entry, process)),
            unread: isChatUnread(entry, seen ? seen.at : seenMapOf(entry.workspaceId)?.[entry.id]),
            backgroundCommands: commands.map(command => ({ id: command.id, description: command.description ?? '', pid: command.pid })),
        });
    }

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

    function groupOf(workspaceId: string): RepoGroupFile | undefined {
        return isRepoGroupWorkspaceId(workspaceId) ? readRepoGroup(dataDir, workspaceId) : undefined;
    }

    const fullReads = deps.reads ? createChatReadRpc({
        reads: deps.reads,
        entryOf,
        toChat: (entry, process) => {
            const chat = toChat(entry, groupOf(entry.workspaceId), process);
            chat.folderId = deps.chatUpdates?.folderOf(entry.workspaceId, entry.id) ?? '';
            return chat;
        },
        toChats: entries => {
            const groups = new Map<string, RepoGroupFile | undefined>();
            const seenMaps = new Map<string, Record<string, string> | undefined>();
            return entries.map(entry => {
                if (!groups.has(entry.workspaceId)) {groups.set(entry.workspaceId, groupOf(entry.workspaceId));}
                return toChat(entry, groups.get(entry.workspaceId), undefined, { at: seenMapOf(entry.workspaceId, seenMaps)?.[entry.id] });
            });
        },
        toMessage: (chatId, turn, process, startHint) => turnToMessage(chatId, turn, process.pendingAskUser ?? [], startHint, askUserAnswersOf(process)),
    }) : undefined;
    function needFullReads() {
        if (!fullReads) {throw new ConnectError('full chat reads are not available on this server', Code.Unimplemented);}
        return fullReads;
    }

    function matches(chat: Chat, filter: Filter): boolean {
        return (filter.kinds.length === 0 || filter.kinds.includes(chat.kind))
            && (!filter.states?.length || filter.states.includes(chat.state))
            && (filter.includeDone || chat.state !== ChatState.DONE);
    }

    async function listFiltered(filter: Filter): Promise<Chat[]> {
        let entries: ProcessIndexEntry[];
        if (filter.allProjects) {
            // Ask per workspace: an unscoped read walks every repo's chats only to drop them.
            const groupIds = (await store.getWorkspaces()).map(w => w.id).filter(isRepoGroupWorkspaceId);
            const ids = [...new Set([GLOBAL_WORKSPACE_ID, ...groupIds])];
            entries = (await Promise.all(ids.map(id => listedSummaries(id, filter)))).flat();
        } else {
            entries = await listedSummaries(workspaceFor(filter.projectId), filter);
        }
        const groups = new Map<string, RepoGroupFile | undefined>();
        const seenMaps = new Map<string, Record<string, string> | undefined>();
        const kept = entries.filter(e => (filter.includeArchived || !e.archived) && (!filter.pinnedOnly || !!e.pinnedAt));
        const chats = kept.map(e => {
            if (!groups.has(e.workspaceId)) {groups.set(e.workspaceId, groupOf(e.workspaceId));}
            const chat = toChat(e, groups.get(e.workspaceId), undefined, { at: seenMapOf(e.workspaceId, seenMaps)?.[e.id] });
            if (filter.includeDetail) {chat.detail = chatDetailToProto(e as unknown as Record<string, unknown>);}
            return chat;
        }).filter(c => matches(c, filter));
        const time = (c: Chat) => Number(c.updatedAt?.seconds ?? 0n);
        if (filter.pinnedOnly) {
            // An app's Pinned list: newest pin first, so rows stay put while their chats run.
            const pinnedAt = new Map(kept.map(e => [e.id, Date.parse(String(e.pinnedAt ?? '')) || 0]));
            return chats.sort((a, b) => (pinnedAt.get(b.id) ?? 0) - (pinnedAt.get(a.id) ?? 0) || time(b) - time(a));
        }
        return chats.sort((a, b) => Number(b.pinned) - Number(a.pinned) || time(b) - time(a));
    }

    /** ListChats for one repo, straight from the process store with each row's detail. */
    async function listRepoChats(req: ListChatsRequest): Promise<{ chats: Chat[]; nextPageToken: string }> {
        const ops = deps.repoChatHistory;
        if (!ops) {throw new ConnectError('this server can\'t list a repo\'s chats', Code.Unimplemented);}
        const keep = (chat: Chat) => (req.kinds.length === 0 || req.kinds.includes(chat.kind)) && (req.states.length === 0 || req.states.includes(chat.state))
            && (req.includeArchived || !chat.archived);
        if (req.pinnedOnly) {
            const seenMap = seenMapOf(req.repoId);
            const chats = (await ops.pinned(req.repoId)).map(entry => {
                const chat = toChat({ ...entry, botControl: undefined }, undefined, undefined, { at: seenMap?.[entry.id] });
                if (req.includeDetail) {chat.detail = pinnedEntryDetail(entry);}
                return chat;
            }).filter(keep);
            return { chats, nextPageToken: '' };
        }
        const offset = offsetOf(req.pageToken);
        const limit = req.pageSize > 0 ? req.pageSize : 100;
        const { rows, hasMore } = await ops.list(req.repoId, { limit, offset, unseenOnly: req.unseenOnly, statuses: req.statusIn });
        const chats = rows.map(({ process, item }) => {
            const chat = toChat(entryOf(process), undefined, process, { at: item.seenAt });
            if (req.includeDetail) {chat.detail = historyItemDetail(item);}
            return chat;
        }).filter(keep);
        return { chats, nextPageToken: continuePage(offset, rows.length, hasMore) };
    }

    /** A chat still waiting in the queue has a task but no process yet. */
    async function queuedTask(id: string): Promise<boolean> {
        if (!isQueueProcessId(id) || await exists(id)) {return false;}
        return Boolean(await deps.queue?.task(toTaskId(id)));
    }

    /** Whether a chat exists, without reading its whole transcript. */
    async function exists(id: string): Promise<boolean> {
        return !!(await getProcessInfo(store, id));
    }

    async function isLive(id: string): Promise<boolean> {
        return await exists(id) || await queuedTask(id);
    }

    async function load(id: string): Promise<{ chat: Chat; process: AIProcess }> {
        // One page of turns, not the whole history: getProcess reads every turn,
        // which cost ~0.5 s per read on a 3,000-message chat (and WatchChat reads
        // once a second). The chat's fields need only the newest turns.
        const history = await store.getProcessHistory(id, undefined, { limit: PAGE_SIZE, light: true });
        const process = history?.process;
        if (!process) {throw new ConnectError(`chat ${id} not found`, Code.NotFound);}
        // The process has every field the chat needs; reading the summaries index
        // here walked every workspace's chats and took ~35 s on a big server.
        const entry = entryOf(process);
        const chat = toChat(entry, groupOf(entry.workspaceId), process);
        chat.folderId = deps.chatUpdates?.folderOf(entry.workspaceId, process.id) ?? '';
        chat.queue = await chatQueueOf(deps.queue, id);
        chat.metadata = metadataOf(process);
        chat.note = noteOf(process);
        chat.autoCompact = autoCompactOf(process);
        chat.restartResume = restartResumeOf(process);
        chat.workRepoIds = await workRepoIdsOf(entry.workspaceId);
        chat.checklist = checklistOf(withLiveTurn(process.id, history.page.turns));
        return { chat, process };
    }

    /** The chat, or for a task still waiting in its queue (no process yet), a stub carrying its queue place. */
    async function loadOrQueued(id: string): Promise<Chat> {
        try {
            return await loadFull(id);
        } catch (error) {
            const queue = await chatQueueOf(deps.queue, id);
            if (!queue) {throw error;}
            return queuedChat(id, queue);
        }
    }

    /** A chat that has no process yet: still waiting in the queue, or one that ended there (failed or cancelled before it ran). */
    function queuedChat(id: string, queue: QueueTask): Chat {
        const state = queue.status === 'failed' ? ChatState.FAILED : queue.status === 'cancelled' ? ChatState.IDLE : ChatState.WORKING;
        return create(ChatSchema, {
            id, kind: ChatKind.CHAT, state, title: queue.displayName || 'Queued chat', repoId: queue.repoId,
            createdAt: queue.createdAt, updatedAt: queue.createdAt, queue,
        });
    }

    /** The chat a queue op (retry, summarize) just started: its process when it has one, else the queued task. */
    async function createFromQueue(result: { task: Record<string, unknown> }): Promise<{ chat: Chat }> {
        const taskId = String(result.task.id ?? '');
        if (!taskId) {throw new ConnectError('the server did not return the new chat', Code.Internal);}
        const chat = await loadOrQueued(toQueueProcessId(taskId)).catch(() => create(ChatSchema, { id: toQueueProcessId(taskId), state: ChatState.WORKING }));
        // The new task as the queue serialized it (payload and config), not the list summary.
        if (Object.keys(result.task).length > 1) {chat.queue = queueTaskFromRow(result.task, chat.queue?.position ?? -1);}
        return { chat };
    }

    const queueOps = (): QueueOps => {
        if (!deps.queue) {throw new ConnectError('this server has no queue', Code.Unimplemented);}
        return deps.queue;
    };

    /**
     * A page of a chat's turns, read back far enough to hold the reply each
     * steered message on it went into, so the message shows inside that reply
     * (see `steerSections`) and the next page starts before it.
     */
    async function readTurns(chatId: string, workspaceId: string | undefined, limit: number, before?: number) {
        const read = (n: number) => store.getProcessHistory(chatId, workspaceId, { limit: n, light: true, ...(before !== undefined ? { beforeTurnIndex: before } : {}) });
        let history = await read(limit);
        for (let extra = 8, n = limit; history?.page.hasMore && hasStrayedSteer(history.page.turns) && extra <= STEER_LOOKBACK; extra *= 2) {
            const wider = Math.min(limit + extra, MAX_PAGE_SIZE);
            if (wider === n) {break;}
            n = wider;
            history = await read(n);
        }
        return history && { process: history.process, turns: history.page.turns,
            next: history.page.hasMore && history.page.oldestTurnIndex !== null ? String(history.page.oldestTurnIndex) : '' };
    }

    async function messagesPage(process: AIProcess, limit: number, before?: number): Promise<{ messages: Message[]; turns: ConversationTurn[]; next: string }> {
        const page = await readTurns(process.id, undefined, limit, before);
        const turns = page?.turns ?? process.conversationTurns ?? [];
        return { messages: liveMessages(process, turns), turns, next: page?.next ?? '' };
    }

    /**
     * `turns` with the streaming reply as the executor holds it now. The stored
     * streaming turn is only rewritten every few seconds; the live one has every
     * chunk so far. Same ids and times, so a client sees the text grow rather
     * than a new message.
     */
    function withLiveTurn(chatId: string, turns: ConversationTurn[]): ConversationTurn[] {
        const live = store.getLiveStreamingTurn?.(chatId);
        const streaming = live ? turns.filter(t => t.role === 'assistant' && t.streaming).at(-1) : undefined;
        return !streaming || !live ? turns : turns.map(t => t === streaming ? { ...t, content: live.content, timeline: live.timeline } : t);
    }

    function liveMessages(process: AIProcess, turns: ConversationTurn[]): Message[] {
        return turnsToMessages(process.id, withLiveTurn(process.id, turns), process.pendingAskUser ?? [], shownAsMessage, askUserAnswersOf(process));
    }

    function choiceToPayload(model: ModelChoice | undefined): Record<string, unknown> {
        if (!model) {return {};}
        if (model.auto) {return { context: { autoProviderRouting: { requested: true } } };}
        return {
            ...(model.provider ? { provider: model.provider } : {}),
            ...(model.model ? { model: model.model } : {}),
            ...(model.effort ? { reasoningEffort: model.effort } : {}),
        };
    }

    async function lastVisibleTurn(processId: string): Promise<ConversationTurn | undefined> {
        let beforeTurnIndex: number | undefined;
        while (true) {
            const history = await store.getProcessHistory(processId, undefined, { limit: PAGE_SIZE, light: true, beforeTurnIndex });
            if (!history) {throw new ConnectError(`chat ${processId} not found`, Code.NotFound);}
            const last = history.page.turns.filter(t => !t.displayOnly).at(-1);
            if (last || !history.page.hasMore || history.page.oldestTurnIndex === null) {return last;}
            beforeTurnIndex = history.page.oldestTurnIndex;
        }
    }

    const turnActions = (): TurnActions => {
        if (!deps.turnActions) {throw new ConnectError('this server can\'t change messages', Code.Unimplemented);}
        return deps.turnActions;
    };
    async function rewind(chatId: string, turnIndex: number) {
        return settingsOrThrow(() => turnActions().rewind(chatId, turnIndex));
    }

    /** Runs a message op (send, note retarget); an APIError becomes a ConnectError carrying the HTTP status and error code. */
    async function messageOp<T>(run: (ops: ChatMessageOps) => Promise<T>): Promise<T> {
        if (!deps.messages) {throw new ConnectError('this server can\'t send messages', Code.Unimplemented);}
        try {
            return await run(deps.messages);
        } catch (error) {
            const status = error instanceof APIError ? error.statusCode : 500;
            const message = error instanceof Error && error.message ? error.message : `HTTP ${status}`;
            const code = status === 410 ? Code.FailedPrecondition : connectCodeForStatus(status);
            throw new ConnectError(message, code, {
                [HTTP_STATUS_HEADER]: String(status),
                ...(error instanceof APIError && error.code ? { [ERROR_CODE_HEADER]: error.code } : {}),
            });
        }
    }

    /** Hands a follow-up to the chat. The delivery is plain JSON: dates as strings, no undefined members (a Struct takes neither). */
    async function deliver(chatId: string, text: string, options: {
        model?: ModelChoice; mode?: ChatMode; delivery?: DeliveryMode; attachments?: ReturnType<typeof attachmentsPayload>; images?: string[]; skills?: string[];
        extra?: Record<string, unknown>; workspaceId?: string; deliveryOnly?: boolean;
    }): Promise<AcceptedSend> {
        const before = options.deliveryOnly ? new Set<string>() : new Set(((await load(chatId)).process.pendingMessages ?? []).map(m => m.id));
        const extra = options.extra ?? {};
        const delivery = options.delivery === DeliveryMode.STEER ? 'immediate'
            : options.delivery === DeliveryMode.QUEUE || typeof extra.deliveryMode !== 'string' ? 'enqueue' : undefined;
        const result = await messageOp(ops => ops.sendMessage(chatId, {
            ...extra,
            content: text,
            ...(options.model?.provider ? { provider: options.model.provider } : {}),
            ...(options.model?.model ? { model: options.model.model } : {}),
            ...(options.model?.effort ? { reasoningEffort: options.model.effort } : {}),
            ...(options.mode && MODE_NAMES[options.mode] ? { mode: MODE_NAMES[options.mode] } : {}),
            ...(delivery ? { deliveryMode: delivery } : {}),
            ...(options.attachments?.length ? { attachments: options.attachments } : {}),
            ...(options.images?.length ? { images: options.images } : {}),
            ...(options.skills?.length ? { skillNames: options.skills } : {}),
        }, options.workspaceId));
        return {
            delivery: JSON.parse(JSON.stringify(result)) as JsonObject,
            turnIndex: typeof result.turnIndex === 'number' ? result.turnIndex : undefined,
            before,
        };
    }

    /** Builds the answer to an accepted send: the user message as stored (or as queued), the chat and how it was delivered. */
    async function answerSend(chatId: string, text: string, accepted: AcceptedSend, deliveryOnly?: boolean): Promise<{ message?: Message; chat?: Chat; delivery: JsonObject }> {
        const { delivery: deliveryInfo, turnIndex, before } = accepted;
        if (deliveryOnly) {return { delivery: deliveryInfo };}
        const { chat, process } = await load(chatId);
        const queued = chat.queued.find(q => !before.has(q.id));
        if (queued) {
            return { chat, delivery: deliveryInfo, message: create(MessageSchema, { id: queued.id, chatId, role: Role.USER, createdAt: queued.createdAt, parts: textParts(text) }) };
        }
        const { messages } = await messagesPage(process, 4);
        const mine = (turnIndex !== undefined ? messages.find(m => m.id === `t${turnIndex}`) : undefined)
            ?? [...messages].reverse().find(m => m.role === Role.USER)
            ?? create(MessageSchema, { chatId, role: Role.USER, parts: textParts(text) });
        return { message: mine, chat, delivery: deliveryInfo };
    }

    /** Sends a follow-up and answers with the user message as stored (or as queued), the chat and how it was delivered. */
    async function send(chatId: string, text: string, options: Parameters<typeof deliver>[2]): Promise<{ message?: Message; chat?: Chat; delivery: JsonObject }> {
        return answerSend(chatId, text, await deliver(chatId, text, options), options.deliveryOnly);
    }

    const actions = (): ChatActions => {
        if (!deps.chatActions) {throw new ConnectError('this server can\'t run chat actions', Code.Unimplemented);}
        return deps.chatActions;
    };
    const settings = (): ChatSettingsOps => {
        if (!deps.chatSettings) {throw new ConnectError('this server can\'t change chat settings', Code.Unimplemented);}
        return deps.chatSettings;
    };
    async function settingsOrThrow<T>(run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (error) {
            throw settingsError(error);
        }
    }
    /** The chat with its Chat Pad, for GetChat and UpdateChat. */
    async function loadFull(id: string): Promise<Chat> {
        const { chat } = await load(id);
        if (deps.chatSettings) {chat.pad = padOf(await settingsOrThrow(() => settings().getPad(id)));}
        return chat;
    }
    async function actionOrThrow<T>(run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (error) {
            if (error instanceof ChatUpdateError) {throw new ConnectError(error.message, UPDATE_ERROR_CODES[error.status]);}
            throw error;
        }
    }

    /** UpdateChat's settings masks: auto-compact, pending resumes and the Chat Pad. */
    async function applySettings(chatId: string, input: Chat, paths: string[], padRevision: bigint): Promise<void> {
        if (paths.includes('auto_compact')) {
            const auto = input.autoCompact;
            await settingsOrThrow(() => settings().setAutoCompact(chatId, { enabled: !!auto?.enabled, thresholdTokens: Number(auto?.thresholdTokens ?? 0n) }));
        }
        if (paths.includes('auto_compact.paused') && !input.autoCompact?.pausedReason) {
            await settingsOrThrow(() => settings().resumeAutoCompact(chatId));
        }
        if (paths.includes('restart_resume') && !input.restartResume) {
            if (!await settingsOrThrow(() => settings().cancelRestartResume(chatId))) {
                throw new ConnectError('the chat has no pending restart resume', Code.FailedPrecondition);
            }
        }
        if (paths.includes('usage_limit') && !input.usageLimit) {
            if (!await settingsOrThrow(() => settings().cancelUsageLimitRetry(chatId))) {
                throw new ConnectError('the chat has no pending usage-limit retry', Code.FailedPrecondition);
            }
        }
        if (paths.includes('pad')) {
            const pad = input.pad;
            await settingsOrThrow(() => settings().replacePad(chatId, {
                rows: (pad?.rows ?? []).map(r => ({ ...(r.id ? { id: r.id } : {}), key: r.key, value: r.value })),
                note: pad?.note ?? '', expectedRevision: Number(padRevision),
            }));
        }
    }

    const impl: ServiceImpl<typeof ChatService> & ChatWatches = {
        async listChats(req) {
            if (req.projectFeed) {
                const { nextPageToken, ...projectFeed } = await projectChatFeedAnswer(deps.projectActivity, req.projectId, req.projectFeed, req.pageSize, req.pageToken);
                return { chats: [], nextPageToken, projectFeed };
            }
            if (req.allWorkspaces) {return needFullReads().listIndex(req);}
            if (req.repoId) {return listRepoChats(req);}
            const chats = await listFiltered(req);
            const page = slicePage(chats, req.pageToken, req.pageSize > 0 ? req.pageSize : chats.length);
            return { chats: page.items, nextPageToken: page.nextPageToken };
        },

        async searchChats(req) {
            if (req.messagesOnly) {return needFullReads().searchMessages(req);}
            const query = req.query.trim();
            if (!query) {return { results: [] };}
            const limit = Math.min(req.limit > 0 ? req.limit : 20, 100);
            const chats = await listFiltered({ projectId: req.projectId, allProjects: !req.projectId, kinds: [], includeDone: true });
            const byId = new Map(chats.map(c => [c.id, c]));
            const results: ChatSearchResult[] = [];
            const seen = new Set<string>();
            const add = (chat: Chat, messageId: string, hit: { snippet: string; highlights: { start: number; length: number }[] }) => {
                if (seen.has(chat.id) || results.length >= limit) {return;}
                seen.add(chat.id);
                results.push(create(ChatSearchResultSchema, { chat, messageId, ...hit }));
            };
            for (const chat of chats) {
                const hit = snippetAround(chat.title, query);
                if (hit) {add(chat, '', hit);}
            }
            let hits: Awaited<ReturnType<NonNullable<ProcessStore['searchConversations']>>>['results'] = [];
            try {
                hits = (await store.searchConversations?.(query, { limit: limit * 5 }))?.results ?? [];
            } catch { /* query the full-text index can't parse: titles and previews only */ }
            for (const hit of hits) {
                const chat = byId.get(hit.processId);
                if (chat) {add(chat, `t${hit.turnIndex}`, snippetFromMarked(hit.snippet));}
            }
            for (const chat of chats) {
                const hit = snippetAround(chat.preview, query);
                if (hit) {add(chat, '', hit);}
            }
            return { results };
        },

        async getChat(req) {
            const taskId = queueTaskIdOf(req.id);
            let res: { chat: Chat; children?: Chat[] };
            try {
                res = fullReads?.wantsDetail(req) ? await fullReads.getChat(req) : { chat: await loadOrQueued(req.id) };
            } catch (err) {
                // A task stored under its bare id (no queue_ process): the queue detail still finds it.
                const detail = taskId && deps.queue && req.includeQueueTask && err instanceof ConnectError && err.code === Code.NotFound
                    ? await queueCall(() => queueOps().detail(taskId)).catch(() => undefined) : undefined;
                if (!detail) {throw err;}
                return { chat: create(ChatSchema, { id: req.id, queue: queueTaskFromRow(detail.task) }) };
            }
            const chat = res.chat;
            if (taskId && deps.queue && (req.includeQueueTask || req.includeQueueImages || req.includeResolvedPrompt || req.includeQueueProviders)) {
                // The list row is a summary; the detail read carries payload and config (and
                // rebuilds a finished task from its stored record).
                if (req.includeQueueTask) {
                    const detail = await queueCall(() => queueOps().detail(taskId)).catch(() => undefined);
                    if (detail) {chat.queue = queueTaskFromRow(detail.task, chat.queue?.position ?? -1);}
                }
                if (chat.queue && req.includeQueueImages) {chat.queue.images = (await queueCall(() => queueOps().images(taskId))).images;}
                if (chat.queue && req.includeResolvedPrompt) {chat.queue.resolvedPrompt = JSON.parse(JSON.stringify(await queueCall(() => queueOps().resolvedPrompt(taskId)))) as JsonObject;}
                if (chat.queue && req.includeQueueProviders) {chat.queue.providerChoices = await queueCall(() => queueOps().providerChoices(taskId));}
            }
            return res;
        },

        async createChat(req) {
            if (req.task) {return createFromQueue(await queueCall(() => queueOps().create(req.task)));}
            if (req.retryChatId) {return createFromQueue(await queueCall(() => queueOps().retry(req.retryChatId, req.model?.provider ? { provider: req.model.provider } : {})));}
            if (req.summarizeChatIds.length > 0) {
                const { taskId } = await queueCall(() => queueOps().summarize({
                    processIds: [...req.summarizeChatIds], workspaceId: req.projectId, userPrompt: req.text || undefined,
                    ...(req.lensChat ? { lensChat: { inherited: true, source: 'features.commitChatLens' } } : {}),
                }));
                return createFromQueue({ task: { id: taskId } });
            }
            if (!req.text.trim() && req.attachments.length === 0) {throw new ConnectError('text or an attachment is required', Code.InvalidArgument);}
            const group = req.projectId ? groupOf(req.projectId) : undefined;
            if (req.projectId && !group) {throw new ConnectError(`project ${req.projectId} not found`, Code.NotFound);}
            const orchestrator = group?.orchestratorProcessId && await isLive(group.orchestratorProcessId);
            const workspaceId = req.repoId || workspaceFor(req.projectId);
            const modelPayload = choiceToPayload(req.model);
            const context = {
                ...((modelPayload.context as Record<string, unknown> | undefined) ?? {}),
                ...(group && !req.repoId && !orchestrator ? { orchestrator: true } : {}),
                ...(req.skills.length > 0 ? { skills: req.skills } : {}),
            };
            delete modelPayload.context;
            const result = await queueCall(() => queueOps().create({
                type: 'chat',
                priority: 'normal',
                payload: {
                    kind: 'chat', mode: MODE_NAMES[req.mode] ?? 'autopilot', prompt: req.text, workspaceId,
                    ...(req.attachments.length > 0 ? { attachments: attachmentsPayload(req.attachments) } : {}),
                    ...(req.title ? { customTitle: req.title } : {}),
                    ...modelPayload,
                    ...(Object.keys(context).length > 0 ? { context } : {}),
                },
            }));
            const taskId = typeof result.task.id === 'string' ? result.task.id : '';
            if (!taskId) {throw new ConnectError('the server did not return the new chat', Code.Internal);}
            const id = toQueueProcessId(taskId);
            const now = timestampFromDate(new Date());
            const fallback = create(ChatSchema, {
                id, kind: group ? (orchestrator ? ChatKind.THREAD : ChatKind.PROJECT_CHAT) : ChatKind.CHAT, state: ChatState.WORKING,
                title: req.title || req.text.slice(0, 80) || req.attachments[0]?.name || 'Untitled chat', projectId: req.projectId, repoId: req.repoId, model: req.model,
                parentChatId: orchestrator ? group?.orchestratorProcessId ?? '' : '', preview: req.text.slice(0, 200), createdAt: now, updatedAt: now,
                mode: req.mode || ChatMode.AUTOPILOT,
            });
            let chat = fallback;
            try { chat = (await load(id)).chat; } catch { /* still queued: no process yet */ }
            const message = create(MessageSchema, { id: 't0', chatId: id, role: Role.USER, createdAt: now, parts: textParts(req.text),
                attachments: req.attachments.map(a => create(AttachmentSchema, { name: a.name, mimeType: a.mimeType, sizeBytes: BigInt(a.data.length), data: a.mimeType.startsWith('image/') ? a.data : new Uint8Array() })) });
            return { chat, message };
        },

        async updateChat(req) {
            const input = req.chat;
            if (!input?.id) {throw new ConnectError('chat.id is required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            const allowed = new Set(['title', 'pinned', 'state', 'unread', 'archived', 'project_id', 'repo_id', 'folder_id',
                'metadata', 'auto_compact', 'auto_compact.paused', 'restart_resume', 'usage_limit', 'pad', 'note']);
            checkUpdateMask(paths, p => allowed.has(p) || isChatQueuePath(p));
            if (paths.includes('note')) {
                if (!input.note?.path) {throw new ConnectError('note.path is required', Code.InvalidArgument);}
                const note = input.note;
                await messageOp(ops => ops.retargetNote(input.id, {
                    notePath: note.path, ...(note.title ? { noteTitle: note.title } : {}),
                }));
                if (paths.length === 1) {return { chat: await loadFull(input.id) };}
            }
            const queuePaths = paths.filter(isChatQueuePath);
            if (queuePaths.length > 0) {
                await updateChatQueue(queueOps(), input, queuePaths);
                if (queuePaths.length === paths.length) {return { chat: await loadOrQueued(input.id) };}
            }
            const updates = deps.chatUpdates;
            if (!updates) {throw new ConnectError('this server can\'t update chats', Code.Unimplemented);}
            if (paths.includes('state') && input.state !== ChatState.DONE && input.state !== ChatState.IDLE) {
                throw new ConnectError('state can only be set to DONE or IDLE', Code.InvalidArgument);
            }
            if (paths.includes('project_id') && paths.includes('repo_id')) {throw new ConnectError('move to a project or a repo, not both', Code.InvalidArgument);}
            const { process } = await load(input.id);
            if (paths.includes('project_id') && input.projectId && !groupOf(input.projectId)) {throw new ConnectError(`project ${input.projectId} not found`, Code.NotFound);}
            const target = paths.includes('project_id') ? workspaceFor(input.projectId)
                : paths.includes('repo_id') ? input.repoId || GLOBAL_WORKSPACE_ID : undefined;
            let chatId = input.id;
            try {
                // A move copies the chat into the target and archives the original.
                if (target && target !== entryOf(process).workspaceId) {chatId = await updates.move(input.id, target);}
                if (paths.includes('archived')) {await updates.setArchived(chatId, input.archived);}
                if (paths.includes('title') || paths.includes('metadata')) {
                    await settingsOrThrow(() => settings().patch(chatId, {
                        ...(paths.includes('title') ? { customTitle: input.title.trim() || null } : {}),
                        ...(paths.includes('metadata') ? { metadata: (input.metadata ?? {}) as Record<string, unknown> } : {}),
                    }));
                }
                await applySettings(chatId, input, paths, req.padRevision);
                if (paths.includes('pinned')) {await updates.setPinned(chatId, input.pinned);}
                if (paths.includes('unread')) {await updates.setUnread(chatId, input.unread);}
                if (paths.includes('folder_id')) {await updates.setFolder(chatId, input.folderId || null);}
                // The mark lives on the chat itself, in or out of a project; it wins over a project's older thread marks.
                if (paths.includes('state')) {await updates.setResolved(chatId, input.state === ChatState.DONE);}
            } catch (error) {
                if (error instanceof ChatUpdateError) {throw new ConnectError(error.message, UPDATE_ERROR_CODES[error.status]);}
                throw error;
            }
            return { chat: await loadFull(chatId) };
        },

        async deleteChat(req) {
            if (!deps.repoChatHistory) {
                const taskId = queueTaskIdOf(req.id);
                const tracked = taskId && deps.queue ? await deps.queue.task(taskId) : undefined;
                if (taskId && tracked && ['completed', 'failed', 'cancelled'].includes(String(tracked.row.status))) {
                    // A finished task the queue still remembers: drop it there and its chat (and spawned chats) with it.
                    await queueCall(() => queueOps().deleteHistoryEntry(taskId));
                    return {};
                }
                if (taskId && tracked && String(tracked.row.status) === 'queued') {
                    throw new ConnectError(`chat ${req.id} is still queued; cancel it before deleting`, Code.FailedPrecondition);
                }
                try {
                    await load(req.id);
                } catch (err) {
                    // Older queue history kept a task's chat under its bare task id; the queue's history delete finds those.
                    if (taskId && deps.queue && err instanceof ConnectError && err.code === Code.NotFound) {
                        await queueCall(() => queueOps().deleteHistoryEntry(taskId));
                        return {};
                    }
                    throw err;
                }
                await settingsOrThrow(() => settings().remove(req.id));
                return {};
            }
            // Also removes a finished queue entry that has no process, and the spawned subtree.
            const outcome = await deps.repoChatHistory.delete(req.id);
            if (outcome === 'conflict') {throw new ConnectError('the chat is still running or queued', Code.FailedPrecondition);}
            if (outcome === 'notFound') {
                // Older queue history kept a task's chat under its bare task id; the queue's history delete finds those.
                const taskId = queueTaskIdOf(req.id);
                if (taskId && deps.queue) {
                    await queueCall(() => queueOps().deleteHistoryEntry(taskId));
                    return {};
                }
                throw new ConnectError(`chat ${req.id} not found`, Code.NotFound);
            }
            return {};
        },

        async stopChat(req) {
            if (req.forceFail) {
                const taskId = queueTaskIdOf(req.id);
                if (!taskId) {throw new ConnectError(`chat ${req.id} is not a queued task`, Code.FailedPrecondition);}
                await queueCall(() => queueOps().forceFail(taskId, req.reason || undefined));
                return { chat: await loadOrQueued(req.id).catch(() => create(ChatSchema, { id: req.id, state: ChatState.FAILED })) };
            }
            if (await queuedTask(req.id)) {
                await queueCall(() => queueOps().cancel(toTaskId(req.id)));
                return { chat: (await load(req.id).catch(() => undefined))?.chat ?? create(ChatSchema, { id: req.id, state: ChatState.IDLE }) };
            }
            const { process } = await load(req.id);
            let restoredMessages: string[] = [];
            if (process.status === 'running' || process.status === 'queued') {
                restoredMessages = (await settingsOrThrow(() => settings().cancel(req.id)))?.restoredMessages ?? [];
            }
            return { chat: (await load(req.id)).chat, restoredMessages };
        },

        async listMessages(req) {
            if (req.sideNotesOnly) {return { messages: await sideNotes.list(req.workspaceId, req.chatId), nextPageToken: '' };}
            if (req.view === MessageView.FULL || req.pinnedOnly) {return needFullReads().listMessages(req, async () => ({ messages: [], nextPageToken: '' }));}
            const before = req.pageToken ? offsetOf(req.pageToken) : undefined;
            // Read only the page: load() reads every turn, which made a long chat's
            // first page cost as much as its whole history.
            const history = await readTurns(req.chatId, req.workspaceId || undefined,
                Math.min(req.pageSize > 0 ? req.pageSize : PAGE_SIZE, MAX_PAGE_SIZE),
                before);
            if (!history) {
                // A chat still in the queue, or one that ended there before it ran, has no messages yet.
                if (await chatQueueOf(deps.queue, req.chatId)) {return { messages: [], nextPageToken: '' };}
                throw new ConnectError(`chat ${req.chatId} not found`, Code.NotFound);
            }
            const questions = history.process.pendingAskUser ?? [];
            const messages = turnsToMessages(req.chatId, history.turns, questions, shownAsMessage, askUserAnswersOf(history.process));
            return { messages: messages.map(m => withAttachmentRefs(listedMessage(m, req.toolOutputMaxBytes, req.keepToolNames), req.omitAttachmentData)), nextPageToken: history.next };
        },

        async launchTerminal(req) {
            if (!deps.chatTerminal) {throw new ConnectError('LaunchTerminal is not available on this server', Code.Unimplemented);}
            const result = await deps.chatTerminal({ workingDirectory: req.workingDirectory || undefined }).catch((error: unknown) => {
                throw new ConnectError(error instanceof Error ? error.message : 'Failed to launch chat terminal', Code.Internal);
            });
            return { ...result, terminal: result.terminal ?? '', reason: result.reason ?? '' };
        },

        async listCopilotCliSessions(req) {
            if (!deps.copilotCliSessions) {throw new ConnectError('this server can\'t list Copilot CLI sessions', Code.Unimplemented);}
            if (!req.repoId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
            const { sessions, total } = await deps.copilotCliSessions.list(req.repoId, {
                repoFolderOnly: req.repoFolderOnly, query: req.query, offset: req.offset, limit: req.pageSize,
            });
            return {
                sessions: sessions.map(s => ({
                    sessionId: s.id, title: s.title, folder: s.folder, branch: s.branch ?? '',
                    createdAt: s.createdAt ? timestampFromDate(s.createdAt) : undefined, updatedAt: timestampFromDate(s.updatedAt),
                })),
                total,
            };
        },

        async importCopilotCliSession(req) {
            if (!deps.copilotCliSessions) {throw new ConnectError('this server can\'t import Copilot CLI sessions', Code.Unimplemented);}
            if (!req.repoId || !req.sessionId) {throw new ConnectError('repo_id and session_id are required', Code.InvalidArgument);}
            return deps.copilotCliSessions.import(req.repoId, req.sessionId);
        },

        async getAttachment(req) {
            const index = turnIndexOf(req.messageId);
            if (index === undefined) {throw new ConnectError(`message ${req.messageId} not found`, Code.NotFound);}
            const history = await store.getProcessHistory(req.chatId, undefined, { limit: 1, beforeTurnIndex: index + 1, light: true });
            if (!history) {throw new ConnectError(`chat ${req.chatId} not found`, Code.NotFound);}
            const turn = history.page.turns.find(t => t.turnIndex === index);
            const message = turn ? turnToMessage(req.chatId, turn) : undefined;
            const attachment = message ? findAttachment(message, req.attachmentId) : undefined;
            if (!attachment) {throw new ConnectError(`attachment ${req.attachmentId} of message ${req.messageId} not found`, Code.NotFound);}
            if (turn && attachment.data.length === 0) {
                // A file other than an image: its bytes are read on demand.
                const imageCount = (turn.images ?? []).map(imageAttachment).filter(Boolean).length;
                const index = message!.attachments.findIndex((a, i) => (a.id || attachmentIdOf(i)) === attachment.id);
                const data = index >= imageCount ? fileBlockData(turn, index - imageCount) : undefined;
                if (data) {attachment.data = data;}
            }
            return { attachment };
        },

        async sendMessage(req) {
            if (req.sideNote) {return { message: await sideNotes.send(req) };}
            const key = req.idempotencyKey ? `${req.chatId}\u0000${req.idempotencyKey}` : '';
            const previous = key ? recentSends.get(key) : undefined;
            if (previous?.response) {return previous.response;}
            const extra = (req.options ?? {}) as Record<string, unknown>;
            const hasImages = Array.isArray(extra.images) && extra.images.length > 0;
            if (!req.text.trim() && req.attachments.length === 0 && !hasImages) {throw new ConnectError('text or an attachment is required', Code.InvalidArgument);}
            let entry = previous;
            if (!entry) {
                // No await before the entry is stored: an overlapping request with the same key must find it.
                const accepted = (async () => {
                    if (!req.deliveryOnly) {await load(req.chatId);}
                    return deliver(req.chatId, req.text, {
                        model: req.model, mode: req.mode, delivery: req.delivery, attachments: attachmentsPayload(req.attachments), skills: req.skills,
                        extra, workspaceId: req.workspaceId, deliveryOnly: req.deliveryOnly,
                    });
                })();
                entry = { accepted };
                if (key) {
                    const own = entry;
                    recentSends.set(key, own);
                    accepted.catch(() => { if (recentSends.get(key) === own) {recentSends.delete(key);} });
                    if (recentSends.size > 500) {recentSends.delete(recentSends.keys().next().value as string);}
                }
            }
            const answered = entry;
            const accepted = await answered.accepted;
            // The person asked for more: a thread's earlier "resolve when merged" no longer holds.
            cancelThreadResolveRequest(deps.store, req.chatId);
            answered.response = await answerSend(req.chatId, req.text, accepted, req.deliveryOnly);
            return answered.response;
        },

        async answerQuestion(req) {
            const { process } = await load(req.chatId);
            // A decision card (request_decision): record the pick, then tell the chat.
            if (!req.batchId && req.questionId.startsWith(DECISION_ID_PREFIX)) {
                const decision = process.decisions?.find(d => d.id === req.questionId);
                if (!decision) {throw new ConnectError(`decision ${req.questionId} not found`, Code.NotFound);}
                const label = req.answer || req.answers[0]?.options[0] || '';
                const chosen = decision.options.findIndex(o => o.label === label);
                if (chosen < 0) {throw new ConnectError(`"${label}" is not an option of decision ${decision.id}`, Code.InvalidArgument);}
                try {
                    await updateDecisions(deps.store, process.id, decisions => {
                        settleDecision(decisions, decision.id, { chosen, by: 'user' }, new Date().toISOString());
                        return { decisions, result: undefined };
                    });
                } catch (err) {
                    throw new ConnectError(err instanceof Error ? err.message : String(err), Code.FailedPrecondition);
                }
                // Steers a running turn, else starts the next one.
                await send(process.id, decisionMessage(decision, chosen), { delivery: DeliveryMode.STEER });
                return { chat: (await load(req.chatId)).chat };
            }
            if (req.batchId) {
                // The batch as the client sends it: skips, deferrals, receipts and partial sets pass through.
                await settingsOrThrow(() => turnActions().answerQuestions(process.id, req.batchId, req.answers.map(a => rawAnswer(a, process.pendingAskUser?.find(q => q.questionId === a.questionId)))));
                return { chat: (await load(req.chatId)).chat };
            }
            const given: Pick<Answer, 'questionId' | 'options' | 'text' | 'skipped'>[] = req.answers.length > 0
                ? req.answers
                : [{ questionId: req.questionId, options: [], text: req.answer, skipped: false }];
            if (given.every(a => a.skipped)) {
                // Dismiss: skip the whole set the questions belong to. A posted set closes without waking the chat.
                const batchIds = new Set(given.map(a => {
                    const question = process.pendingAskUser?.find(q => q.questionId === a.questionId);
                    if (!question) {throw new ConnectError(`question ${a.questionId} is not waiting`, Code.FailedPrecondition);}
                    return question.batchId;
                }));
                if (batchIds.size > 1) {throw new ConnectError('dismiss one batch of questions at a time', Code.InvalidArgument);}
                const [batchId] = batchIds;
                const skipped = (process.pendingAskUser ?? []).filter(q => q.batchId === batchId).map(q => ({ questionId: q.questionId, skipped: true }));
                await settingsOrThrow(() => turnActions().answerQuestions(req.chatId, batchId, skipped));
                return { chat: (await load(req.chatId)).chat };
            }
            const answers = given.map(a => {
                const question = process.pendingAskUser?.find(q => q.questionId === a.questionId);
                if (!question) {throw new ConnectError(`question ${a.questionId} is not waiting`, Code.FailedPrecondition);}
                return { question, answer: answerValue(question, a.options, a.text) };
            });
            const batches = new Set(answers.map(a => a.question.batchId));
            if (batches.size > 1) {throw new ConnectError('answer one batch of questions at a time', Code.InvalidArgument);}
            const missing = (process.pendingAskUser ?? []).filter(q => q.batchId === answers[0].question.batchId && !answers.some(a => a.question.questionId === q.questionId));
            if (missing.length > 0) {
                throw new ConnectError(`answer every question asked together; missing ${missing.map(q => q.questionId).join(', ')}`, Code.InvalidArgument);
            }
            await settingsOrThrow(() => turnActions().answerQuestions(req.chatId, answers[0].question.batchId,
                answers.map(a => ({ questionId: a.question.questionId, answer: a.answer }))));
            return { chat: (await load(req.chatId)).chat };
        },

        async updateMessage(req) {
            const message = req.message;
            const index = message ? turnIndexOf(message.id) : undefined;
            if (!message?.chatId || index === undefined) {throw new ConnectError('message.chat_id and message.id are required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const unknown = paths.filter(p => p !== 'pinned' && p !== 'archived' && p !== 'text');
            if (unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            const { process } = await load(message.chatId);
            const history = await store.getProcessHistory(process.id, undefined, {
                limit: 1, beforeTurnIndex: index + 1, light: true,
            });
            const turn = history?.page.turns.find(t => t.turnIndex === index);
            if (!turn) {throw new ConnectError(`message ${message.id} not found`, Code.NotFound);}
            if (paths.includes('text')) {
                // Edit, or retry with the same text: rewind to the user message and send in its place.
                if (paths.length > 1) {throw new ConnectError('"text" is updated on its own', Code.InvalidArgument);}
                if (turn.role !== 'user') {throw new ConnectError('only your own messages can be edited', Code.InvalidArgument);}
                // Reads strip the <attached_file> blocks, so an edit or retry
                // sends only the typed text: put the original files back.
                const typed = messageText(message);
                const tail = attachedFileBlocks(typed).length > 0 ? '' : attachedFilesTail(turn.content ?? '');
                const text = typed.trim() ? typed + tail : (tail.trimStart() || typed);
                // Empty text retries a message that has only images or files.
                if (!text.trim() && !turn.images?.length) {throw new ConnectError('text is required', Code.InvalidArgument);}
                await rewind(process.id, turn.turnIndex);
                const sent = await send(process.id, text, { images: turn.images });
                return { message: sent.message, chat: sent.chat };
            }
            let pinnedAt = turn.pinnedAt instanceof Date ? turn.pinnedAt.toISOString() : turn.pinnedAt as string | undefined;
            let archived = turn.archived === true;
            if (paths.includes('pinned')) {
                pinnedAt = (await settingsOrThrow(() => turnActions().setPinned(process.id, index, message.pinned))).pinnedAt ?? undefined;
            }
            if (paths.includes('archived')) {
                await settingsOrThrow(() => turnActions().setArchived(process.id, index, message.archived));
                archived = message.archived;
            }
            const updated = turnToMessage(process.id, turn);
            updated.pinned = !!pinnedAt;
            updated.pinnedAt = ts(pinnedAt);
            updated.archived = archived;
            return { message: updated };
        },

        async deleteMessage(req) {
            if (!req.chatId || !req.messageId) {throw new ConnectError('chat_id and message_id are required', Code.InvalidArgument);}
            // A side note (needs the workspace): nothing leaves the conversation.
            if (req.workspaceId && deps.sideNotes && turnIndexOf(req.messageId) === undefined
                && await sideNotes.delete(req.workspaceId, req.chatId, req.messageId)) {
                return { text: '', images: [], messagesRemoved: 0 };
            }
            const { process } = await load(req.chatId);
            const queued = process.pendingMessages?.find(m => m.id === req.messageId);
            if (queued) {
                await actionOrThrow(() => actions().deleteQueued(req.chatId, req.messageId));
                return { text: stripInjectedUserBlocks(queued.content ?? ''), images: [], messagesRemoved: 0, chat: (await load(req.chatId)).chat };
            }
            const index = turnIndexOf(req.messageId);
            if (index === undefined) {throw new ConnectError(`message ${req.messageId} not found`, Code.NotFound);}
            const result = await rewind(process.id, index);
            return {
                text: stripInjectedUserBlocks(result.restored.content ?? ''),
                images: result.restored.images ?? [],
                messagesRemoved: result.turnsRemoved,
                chat: (await load(req.chatId)).chat,
            };
        },

        async forkChat(req) {
            const { process } = await load(req.chatId);
            if (req.messageId) {
                const index = turnIndexOf(req.messageId);
                if (index === undefined || index !== (await lastVisibleTurn(process.id))?.turnIndex) {
                    throw new ConnectError('forking at an earlier message is not supported yet; fork the whole chat', Code.Unimplemented);
                }
            }
            const forked = await actionOrThrow(() => actions().fork(req.chatId));
            return { chat: (await load(forked.id)).chat };
        },

        async retryNow(req) {
            await load(req.chatId);
            const { process } = await load(req.chatId);
            const resumed = restartResumeOf(process) && deps.chatSettings
                ? await settingsOrThrow(() => settings().resumeRestartNow(req.chatId))
                : await actionOrThrow(() => actions().retryUsageLimitNow(req.chatId));
            if (!resumed) {
                throw new ConnectError('the chat is not waiting for a usage limit or a restart resume', Code.FailedPrecondition);
            }
            return { chat: (await load(req.chatId)).chat };
        },

        async listCommands(req) {
            const repoId = req.chatId ? (await load(req.chatId)).chat.repoId : req.repoId;
            return { commands: commandsFor(deps.skills ? await deps.skills.list(repoId, false) : []) };
        },

        getQueue: (req) => getQueue(queueOps(), req),
        updateQueue: (req) => updateQueue(queueOps(), req),
        async listRecentPrompts(req) {
            return { prompts: listRecentPrompts(store as RecentPromptsStore, req.projectId, req.limit) };
        },

        async listChatGroups(req) {
            return { groups: listChatGroups(deps.chatGroups, workspaceFor(req.projectId), req.type, req.includeHidden) };
        },

        async completePrompt(req) {
            const result = await deps.promptSuggestions?.complete({
                prefix: req.prefix, workspaceId: req.projectId, processId: req.chatId, surface: req.surface, mode: req.mode,
            });
            return { completion: result?.completion ?? '', source: result?.source ?? '', historySource: result?.historySource ?? '' };
        },

        async compactChat(req) {
            await load(req.chatId);
            if (req.cancel) {
                await settingsOrThrow(() => settings().cancelCompaction(req.chatId));
                return { chat: (await load(req.chatId)).chat, state: CompactState.CANCELLED, messagesRemoved: 0, tokensRemoved: 0n };
            }
            let result;
            try {
                result = await settingsOrThrow(() => settings().compact(req.chatId, req.instructions));
            } catch (err) {
                // 400: no provider session yet; 422: the provider can't compact.
                if (err instanceof ConnectError && err.code === Code.InvalidArgument) {throw new ConnectError(err.rawMessage, Code.FailedPrecondition);}
                throw err;
            }
            const state = result.state === 'queued' ? CompactState.QUEUED : result.state === 'running' ? CompactState.RUNNING : CompactState.COMPLETED;
            return {
                chat: (await load(req.chatId)).chat, state,
                messagesRemoved: result.messagesRemoved ?? 0, tokensRemoved: BigInt(Math.round(result.tokensRemoved ?? 0)),
            };
        },

        async runCommand(req, context) {
            const { process } = await load(req.chatId);
            if (!req.name) {throw new ConnectError('name is required', Code.InvalidArgument);}
            const workspaceId = (process.metadata as { workspaceId?: string } | undefined)?.workspaceId;
            if (!deps.canvasExtensions || !workspaceId) {return { handled: false };}
            try {
                return { handled: await deps.canvasExtensions.runCommand(workspaceId, req.chatId, req.name, req.args, context.signal) };
            } catch (error) {
                throw new ConnectError(error instanceof Error ? error.message : String(error), Code.FailedPrecondition);
            }
        },

        async *watchChats(req, context): AsyncGenerator<WatchChatsResponse> {
            const event = (e: WatchChatsResponse['event']) => ({ event: e }) as WatchChatsResponse;
            const sent = new Map<string, Chat>();
            const reads = new WatchReads(deps.changes, 'chats', { minIntervalMs: pollMs, resyncMs: WATCH_RESYNC_MS, idleMs: heartbeatMs });
            // Send the response headers now; the first list can take a while on a big store.
            yield event({ case: 'heartbeat', value: true });
            reads.read();
            for (const chat of await listFiltered(req)) {
                sent.set(chat.id, chat);
                yield event({ case: 'chat', value: chat });
            }
            yield event({ case: 'synced', value: true });
            let lastSent = Date.now();
            while (!context.signal.aborted) {
                const due = await reads.next(context.signal);
                if (context.signal.aborted) {break;}
                const current = due ? (reads.read(), await listFiltered(req)) : undefined;
                const ids = new Set(current?.map(c => c.id) ?? sent.keys());
                for (const chat of current ?? []) {
                    const before = sent.get(chat.id);
                    if (!before || !equals(ChatSchema, before, chat)) {
                        sent.set(chat.id, chat);
                        lastSent = Date.now();
                        yield event({ case: 'chat', value: chat });
                    }
                }
                for (const id of [...sent.keys()].filter(id => !ids.has(id))) {
                    sent.delete(id);
                    lastSent = Date.now();
                    yield event({ case: 'removedChatId', value: id });
                }
                if (Date.now() - lastSent >= heartbeatMs) {
                    lastSent = Date.now();
                    yield event({ case: 'heartbeat', value: true });
                }
            }
        },

        async *watchChat(req, context): AsyncGenerator<WatchChatResponse> {
            if (req.activity) {
                if (!deps.activity) {throw new ConnectError('chat activity streams are not available on this server', Code.Unimplemented);}
                yield* deps.activity(req, context.signal);
                return;
            }
            const limit = req.toolOutputMaxBytes;
            const event = (e: WatchChatResponse['event']) => ({
                event: e.case === 'message' ? { case: 'message', value: withAttachmentRefs(limitToolOutputs(e.value, limit, req.keepToolNames), req.omitAttachmentData) }
                    : e.case === 'part' && e.value.part ? { case: 'part', value: { ...e.value, part: limitPartToolOutput(e.value.part, limit, req.keepToolNames) } }
                        : e,
            }) as WatchChatResponse;
            // A chat still in the queue has no process: send it as the queue has it until it starts.
            let first: { chat: Chat; process: AIProcess } | undefined;
            let waiting: Chat | undefined;
            let waitingSent = Date.now();
            while (!first) {
                try {
                    first = await load(req.chatId);
                } catch (error) {
                    if (!(error instanceof ConnectError && error.code === Code.NotFound)) {throw error;}
                    const queue = await chatQueueOf(deps.queue, req.chatId);
                    if (!queue) {throw error;}
                    const queued = queuedChat(req.chatId, queue);
                    if (!waiting || !equals(ChatSchema, waiting, queued)) {
                        waiting = queued;
                        waitingSent = Date.now();
                        yield event({ case: 'chat', value: queued });
                    } else if (Date.now() - waitingSent >= heartbeatMs) {
                        waitingSent = Date.now();
                        yield event({ case: 'heartbeat', value: true });
                    }
                    await sleep(pollMs, context.signal);
                    if (context.signal.aborted) {return;}
                }
            }
            let chat = first.chat;
            let process = first.process;
            const sentMessages = new Map<string, Message>();
            // Read the messages before the first event so every later change is seen as a change.
            const firstPage = await messagesPage(process, PAGE_SIZE);
            const initial = firstPage.messages;
            // The turns behind the latest page read, for rebuilding the streaming reply between reads.
            let pageTurns = firstPage.turns;
            yield event({ case: 'chat', value: chat });
            const afterIndex = initial.findIndex(m => m.id === req.afterMessageId);
            for (const m of initial) {
                sentMessages.set(m.id, m);
            }
            if (req.afterMessageId) {
                for (const m of initial.slice(afterIndex + 1)) {
                    yield event({ case: 'message', value: m });
                }
            }
            let lastSent = Date.now();
            /** The message for `m` as a change event, or undefined when the client already has it. */
            const changeOf = (m: Message): WatchChatResponse['event'] | undefined => {
                const before = sentMessages.get(m.id);
                if (before && equals(MessageSchema, before, m)) {return undefined;}
                sentMessages.set(m.id, m);
                lastSent = Date.now();
                const onlyTextGrew = before && m.streaming && before.parts.length === m.parts.length
                    && before.parts.slice(0, -1).every((p, i) => equals(PartSchema, p, m.parts[i]));
                return onlyTextGrew
                    ? { case: 'part', value: create(PartUpdateSchema, { messageId: m.id, part: m.parts[m.parts.length - 1] }) }
                    : { case: 'message', value: m };
            };
            // Streamed chunks wake the loop between store reads: the reply's text is
            // read from the executor's live buffers and sent as it grows.
            const output = liveOutputWaker(store, process.id, context.signal);
            let nextRead = Date.now() + pollMs;
            try {
                while (!context.signal.aborted) {
                    await output.wait(nextRead - Date.now());
                    if (context.signal.aborted) {break;}
                    if (Date.now() < nextRead) {
                        // Woken by streamed output: send the streaming reply's live text. Once the
                        // turn has ended only a store read has its final form.
                        for (const m of store.getLiveStreamingTurn?.(process.id) ? liveMessages(process, pageTurns) : []) {
                            const change = changeOf(m);
                            if (change) {yield event(change);}
                        }
                        await sleep(liveIntervalMs, context.signal);
                        continue;
                    }
                    nextRead = Date.now() + pollMs;
                    let next: { chat: Chat; process: AIProcess };
                    try {
                        next = await load(req.chatId);
                    } catch (err) {
                        if (err instanceof ConnectError && err.code === Code.NotFound) {return;}
                        throw err;
                    }
                    process = next.process;
                    if (!equals(ChatSchema, chat, next.chat)) {
                        chat = next.chat;
                        lastSent = Date.now();
                        yield event({ case: 'chat', value: chat });
                    }
                    // The stored streaming turn lags the live one: never send it over newer live text.
                    const page = await messagesPage(process, 4);
                    const messages = page.messages;
                    pageTurns = page.turns;
                    // A rewind drops turns: anything sent at or after this page's oldest turn that isn't in it is gone.
                    const oldest = Math.min(...messages.map(m => turnIndexOf(m.id) ?? Infinity));
                    const present = new Set(messages.map(m => m.id));
                    for (const id of [...sentMessages.keys()]) {
                        const index = turnIndexOf(id);
                        if (present.has(id) || index === undefined || (messages.length > 0 && index < oldest)) {continue;}
                        sentMessages.delete(id);
                        lastSent = Date.now();
                        yield event({ case: 'removedMessageId', value: id });
                    }
                    for (const m of messages) {
                        const change = changeOf(m);
                        if (change) {yield event(change);}
                    }
                    if (Date.now() - lastSent >= heartbeatMs) {
                        lastSent = Date.now();
                        yield event({ case: 'heartbeat', value: true });
                    }
                }
            } finally {
                output.close();
            }
        },
    };
    const served = notifyOnWrites(impl, deps.changes, ['chats', 'projects']);
    router.service(ChatService, served);

    // The first SearchChats after startup took ~2.6 s on a small VM (cold chat list and
    // full-text index pages), later ones ~0.25 s. Run one throwaway search in the
    // background shortly after startup so the first real one is warm.
    const warmupMs = deps.searchWarmupMs ?? 15_000;
    if (warmupMs >= 0) {
        const timer = setTimeout(() => {
            (impl.searchChats as (req: { query: string; limit: number; projectId: string }) => Promise<unknown>)({ query: 'warmup', limit: 1, projectId: '' })
                .catch(() => { /* best effort */ });
        }, warmupMs);
        timer.unref?.();
    }
    return served;
}

/**
 * Whether a chat shows as unread: finished (completed or failed), not
 * archived, and not seen since it ended. Same rule as the web list and the
 * unread badges, which store a chat's end time as its seen stamp when it is read.
 */
export function isChatUnread(entry: Pick<ProcessIndexEntry, 'status' | 'endTime' | 'archived'>, seenAt: string | undefined): boolean {
    if (entry.archived || (entry.status !== 'completed' && entry.status !== 'failed') || !entry.endTime) {return false;}
    if (!seenAt) {return true;}
    return seenAt !== entry.endTime && new Date(seenAt).getTime() !== new Date(entry.endTime).getTime();
}
