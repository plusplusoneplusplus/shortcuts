/**
 * Small features around a chat (`rust/core/src/chat_tools`): Quick Ask side
 * notes, prompt autocomplete, the ids of a user's images, and project threads
 * that resolve themselves. The caller keeps the AI calls, the chat reads and
 * the pull request reads.
 */

import { randomUUID } from 'node:crypto';
import type { AttachmentPayload } from './attachments';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

const EXPORTS = [
    'chatToolRun', 'chatImageIdsBlock', 'chatImageAttachments', 'sideNoteFileName', 'NativeSideNotes', 'NativeThreadResolveRequests',
] as const;

/** The exact addon slice this capability requires. */
export type NativeChatToolsAddon = Pick<typeof Bindings, typeof EXPORTS[number]>;

let cached: NativeChatToolsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeChatTools(): NativeChatToolsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeChatToolsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the chat tools capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function run<T>(op: { op: string } & Record<string, unknown>): T {
    return JSON.parse(loadNativeChatTools().chatToolRun(JSON.stringify(op))) as T;
}

// ============================================================================
// Quick Ask side notes
// ============================================================================

/** Folder of a workspace's side notes. */
export const CHAT_SIDENOTES_DIR_NAME = 'chat-sidenotes';

/** Turns in one side note's thread: the first question and nine follow-ups. */
export const MAX_TURNS_PER_SIDENOTE = 10;

/** The selection a side note is about, with the text around it to find it again. */
export interface ChatSideNoteAnchor {
    selectedText: string;
    contextBefore: string;
    contextAfter: string;
    /** Identifies the selected text. */
    fingerprint: string;
}

export interface ChatSideNoteTurn {
    /** Absent on a first turn that only asked for an explanation. */
    question?: string;
    answer: string;
}

/** A short AI answer about a selection in a chat turn; never part of the chat. */
export interface ChatSideNote {
    id: string;
    processId: string;
    turnIndex: number;
    anchor: ChatSideNoteAnchor;
    question?: string;
    answer: string;
    /** Chip label: the start of the selection. */
    label: string;
    model?: string;
    /** The whole thread, once it has a follow-up; turn 0 repeats `question` and `answer`. */
    turns?: ChatSideNoteTurn[];
    createdAt: string;
}

export interface SideNoteContext {
    question?: string;
    contextBefore?: string;
    contextAfter?: string;
}

/** The chip label of a selection. */
export function buildSideNoteLabel(selectedText: string): string {
    return run({ op: 'sideNoteLabel', text: selectedText });
}

/** Identifies the selected text when its turn renders again. */
export function fingerprintSelection(selectedText: string): string {
    return run({ op: 'fingerprint', text: selectedText });
}

/** A note's turns; one without a thread is its own question and answer. */
export function threadTurns(note: ChatSideNote): ChatSideNoteTurn[] {
    return note.turns?.length ? note.turns : [{ question: note.question, answer: note.answer }];
}

/** The prompt for a question about a text selection, with the thread so far. */
export function buildSideNotePrompt(input: SideNoteContext & { selectedText: string; history?: ChatSideNoteTurn[] }): string {
    return run({ op: 'sideNotePrompt', input });
}

/** The prompt for a question about a cropped figure, sent with its image. */
export function buildRegionAskPrompt(input: SideNoteContext): string {
    return run({ op: 'regionPrompt', input });
}

/** Name of a chat's side note file in {@link CHAT_SIDENOTES_DIR_NAME}. */
export function sidenoteFileName(processId: string): string {
    return loadNativeChatTools().sideNoteFileName(processId);
}

/** The side notes of every chat, one JSON file each; the newest 200 are kept. */
export class ChatSideNotesManager {
    constructor(private readonly dataDir: string) {}

    private of(workspaceId: string, processId: string): Bindings.NativeSideNotes {
        return new (loadNativeChatTools().NativeSideNotes)(this.dataDir, workspaceId, processId);
    }

    /** A chat's notes, oldest first; none when the file is missing or unreadable. */
    async list(workspaceId: string, processId: string): Promise<ChatSideNote[]> {
        return JSON.parse(await this.of(workspaceId, processId).list()) as ChatSideNote[];
    }

    async add(workspaceId: string, processId: string, note: Omit<ChatSideNote, 'id' | 'processId' | 'createdAt'>): Promise<ChatSideNote> {
        return JSON.parse(await this.of(workspaceId, processId).add(JSON.stringify(note), randomUUID(), new Date().toISOString())) as ChatSideNote;
    }

    /** Add an answered follow-up; null when the note is gone or its thread is full. */
    async appendTurn(workspaceId: string, processId: string, id: string, turn: ChatSideNoteTurn): Promise<ChatSideNote | null> {
        return JSON.parse(await this.of(workspaceId, processId).appendTurn(id, JSON.stringify(turn))) as ChatSideNote | null;
    }

    /** Whether there was a note to delete. */
    async delete(workspaceId: string, processId: string, id: string): Promise<boolean> {
        return this.of(workspaceId, processId).delete(id);
    }
}

// ============================================================================
// Prompt autocomplete
// ============================================================================

export interface PromptAutocompleteSettings {
    enabled: boolean;
    /** Empty means choose from the provider's live catalog. */
    model: string;
    timeoutMs: number;
    maxHistoryItems: number;
    maxCompletionChars: number;
    includeGlobalHistory: boolean;
}

export interface PromptAutocompleteStatus {
    model?: string;
    error?: string;
}

export interface PromptAutocompleteSelection extends PromptAutocompleteStatus {
    reasoningEffort?: 'low';
}

/** An explicit available model, or a fast, low-cost model from this account's catalog. */
export function promptAutocompleteModel(models: readonly { id: string }[], requested?: string, failures?: Readonly<Record<string, number>>): PromptAutocompleteSelection {
    return run({ op: 'autocompleteModel', models, requested, failures });
}

/** The saved `promptAutocomplete.ai` settings with their defaults; `force` turns AI on whatever they say. */
export function promptAutocompleteSettings(ai: Partial<PromptAutocompleteSettings> | undefined, force = false): PromptAutocompleteSettings {
    return run({ op: 'autocompleteSettings', ai, force });
}

type PromptHints = Array<{ source: string; text: string }>;

/** What the model is asked, with the user's closest earlier prompts as hints. */
export function promptCompletionPrompt(prefix: string, context: { recentProcessTurns: PromptHints; exactPrefixMatches: PromptHints; recentWorkspacePrompts: PromptHints }): string {
    return run({ op: 'completionPrompt', prefix, context });
}

/** The text to show after `prefix`, or null when the model's answer is no usable completion. */
export function readPromptCompletion(response: string, prefix: string, maxChars: number): string | null {
    return run({ op: 'completion', response, prefix, maxChars });
}

export type PromptCompletionResult =
    | { kind: 'suggestion'; completion: string }
    | { kind: 'empty' }
    | { kind: 'invalid' };

/** Separate malformed replies from valid empty or locally filtered suggestions. */
export function readPromptCompletionResult(response: string, prefix: string, maxChars: number): PromptCompletionResult {
    return run({ op: 'completionResult', response, prefix, maxChars });
}

// ============================================================================
// Chat images
// ============================================================================

const strings = (values: readonly unknown[]) => values.filter((value): value is string => typeof value === 'string');

/** The line that names a turn's images in its prompt; empty without images. */
export function chatImageIdsBlock(images: readonly unknown[] | undefined): string {
    return images?.length ? loadNativeChatTools().chatImageIdsBlock(strings(images)) : '';
}

/**
 * The chat's images with the given ids, as wire attachments. One unknown id
 * refuses them all, so a thread never starts with some of its images missing.
 */
export function chatImageAttachments(ids: readonly unknown[], images: readonly unknown[]): { attachments: AttachmentPayload[] } | { error: string } {
    const known = strings(images);
    const { attachments, error } = loadNativeChatTools().chatImageAttachments(JSON.stringify(ids), known);
    if (!attachments) return { error: error! };
    return { attachments: attachments.map(({ image, ...attachment }) => ({ ...attachment, dataUrl: known[image] })) };
}

// ============================================================================
// Threads that resolve themselves
// ============================================================================

export interface ThreadResolveState {
    /** The chat's status; undefined when it is gone. */
    status?: string;
    /** A question or decision waits on the user. */
    needsUser: boolean;
    endedAt?: Date;
    requestedAt: string;
    now: number;
}

/** What happens to a thread's request; `pullRequests` leaves it to {@link pullRequestResolveVerdict}. */
export function threadResolveVerdict({ endedAt, requestedAt, ...state }: ThreadResolveState): 'resolve' | 'wait' | 'drop' | 'pullRequests' {
    // JSON carries an unreadable date as null, which counts as none.
    return run({ op: 'threadVerdict', ...state, endedAt: endedAt?.getTime(), requestedAt: Date.parse(requestedAt) });
}

/** What a thread's pull requests decide about its request. */
export function pullRequestResolveVerdict(states: Array<'open' | 'merged' | 'closed'>): 'resolve' | 'wait' | 'drop' {
    return run({ op: 'pullRequestVerdict', states });
}

/** The pending `set_thread_resolved` requests, in the process database. */
export class ThreadResolveRequests {
    private readonly native: Bindings.NativeThreadResolveRequests;

    constructor(database: NativeDatabase) {
        const handle = nativeDatabaseHandle(database);
        this.native = observed(withSqliteError(() => new (loadNativeChatTools().NativeThreadResolveRequests)(handle)), 'threadResolveRequests');
    }

    request(processId: string, at: string): void {
        withSqliteError(() => this.native.request(processId, at));
    }

    /** Whether there was a request to drop. */
    cancel(processId: string): boolean {
        return withSqliteError(() => this.native.cancel(processId));
    }

    /** Every request, oldest first. */
    list(): Bindings.ThreadResolveRequest[] {
        return withSqliteError(() => this.native.list());
    }
}
