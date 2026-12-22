/**
 * Message text of the Teams and WhatsApp relays: Markdown to safe Teams HTML
 * or WhatsApp text, answers split into bounded parts, relayed questions and
 * the replies to them, and the failure text a chat may see.
 *
 * Synchronous, as the server TypeScript it replaced was; answers are pinned to
 * that code (and its `marked` 12 lexer) by `rust/core/tests/messaging.rs`.
 * There is no JavaScript fallback. Sending, receipts and routing stay in
 * `packages/coc/src/server/messaging`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const FUNCTIONS = [
    'escapeTeamsMarkdown', 'teamsCodeSpan', 'escapeTeamsHtml',
    'formatTeamsOutbound', 'formatTeamsQuestion', 'formatTeamsQuestionChunks', 'formatTeamsAnswerChunks',
    'formatWhatsAppAnswer', 'formatWhatsAppResultChunks', 'withoutMarkdownBlockquotes', 'parseRelayQuestionReply',
    'relayQuestionHint', 'relayQuestionOptionLines', 'relayFailureMessage',
] as const;

type NativeMessagingAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

let checked: unknown;

function native(): NativeMessagingAddon {
    const addon = loadNativeAddon() as unknown;
    if (addon !== checked) {
        const candidate = addon as NativeMessagingAddon | null;
        if (!candidate || !FUNCTIONS.every(name => typeof candidate[name] === 'function')) {
            throw new NativeAddonLoadError(
                `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the messaging capability.\n` +
                    'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
            );
        }
        checked = addon;
    }
    return addon as NativeMessagingAddon;
}

/** Assistant attribution for delegated sends; it does not change the Teams sender. */
export const TEAMS_CHANNEL_PREFIX = 'CoC \u00b7 ';

/** The largest Teams answer part, in UTF-8 bytes. */
export const TEAMS_ANSWER_MAX_BYTES = 20_000;

export type TeamsOutboundSource = 'markdown' | 'html';

/** Escape Markdown punctuation in plain text sent as Markdown. */
export function escapeTeamsMarkdown(text: string): string {
    return native().escapeTeamsMarkdown(text);
}

/** A Markdown code span whose fence is longer than any backtick run in `text`. */
export function teamsCodeSpan(text: string): string {
    return native().teamsCodeSpan(text);
}

export function escapeTeamsHtml(text: string): string {
    return native().escapeTeamsHtml(text);
}

/** Safe Teams HTML with the attribution in the first text block, outside emphasis and code. */
export function formatTeamsOutbound(text: string, source: TeamsOutboundSource): string {
    return native().formatTeamsOutbound(text, source === 'html');
}

export interface TeamsQuestion {
    progress?: string;
    question: string;
    options: string[];
    draft?: string;
    hint: string;
}

/** Phone-readable relayed question as safe Teams HTML (send with source `html`). */
export function formatTeamsQuestion(question: TeamsQuestion): string {
    return native().formatTeamsQuestion(question);
}

/** Split questions into bounded HTML posts, keeping the reply hint in the last post. */
export function formatTeamsQuestionChunks(question: TeamsQuestion): string[] {
    return native().formatTeamsQuestionChunks(question);
}

/**
 * Format a complete assistant answer as ordered, independently valid Teams HTML replies.
 * `requestLabel` must be an opaque identifier, never a prompt or user-provided excerpt.
 * The caller sends the returned parts in order under the originating thread root.
 */
export function formatTeamsAnswerChunks(
    answer: string, requestLabel: string, contextLabel?: string, reservedContextLabel?: string,
    attribution: 'compact' | 'legacy' = 'compact',
    maxBytes = TEAMS_ANSWER_MAX_BYTES,
): string[] {
    return native().formatTeamsAnswerChunks(answer, {
        request: requestLabel, context: contextLabel, reservedContext: reservedContextLabel,
        legacyAttribution: attribution === 'legacy', maxBytes,
    });
}

/** Keep Markdown as it is, except tables, which become labeled lines. */
export function formatWhatsAppAnswer(text: string): string {
    return native().formatWhatsAppAnswer(text);
}

/** A desktop result as bounded WhatsApp messages, each headed by its receipt and part. */
export function formatWhatsAppResultChunks(text: string, receipt: string): string[] {
    return native().formatWhatsAppResultChunks(text, receipt);
}

/** Markdown with each top-level quotation replaced by a line break. */
export function withoutMarkdownBlockquotes(text: string): string {
    return native().withoutMarkdownBlockquotes(text);
}

/** The parts of an `ask_user` question a chat reply is read against. */
export interface RelayQuestionShape {
    type: string;
    options?: readonly { value: string; label: string; description?: string }[];
    /** Only a textarea question's text draft is used. */
    defaultValue?: unknown;
    /** Index of the recommended option. */
    recommended?: number;
}

export type RelayQuestionReply =
    | { kind: 'answer'; value: string | string[] | boolean; edited?: boolean }
    | { kind: 'skip' }
    | { kind: 'invalid'; error: string };

function nativeQuestion(question: RelayQuestionShape): Bindings.NativeRelayQuestion {
    return {
        type: question.type,
        options: question.options?.map(({ value, label, description }) => ({ value, label, description })),
        defaultText: typeof question.defaultValue === 'string' ? question.defaultValue : undefined,
        recommended: question.recommended,
    };
}

/** Parse a chat reply into an answer for `question`. */
export function parseQuestionReply(question: RelayQuestionShape, text: string): RelayQuestionReply {
    const reply = native().parseRelayQuestionReply(nativeQuestion(question), text);
    if (reply.kind === 'skip') return { kind: 'skip' };
    if (reply.kind === 'invalid') return { kind: 'invalid', error: reply.error! };
    const value = (reply.flag ?? reply.text ?? reply.list)!;
    return { kind: 'answer', value, ...(typeof reply.edited === 'boolean' ? { edited: reply.edited } : {}) };
}

/** One-line reply hint, e.g. `Reply: 1-3, your own answer, or "skip"`. */
export function questionHint(question: RelayQuestionShape): string {
    return native().relayQuestionHint(nativeQuestion(question));
}

/** Numbered option lines of a choice question (`1. Postgres (recommended)`); empty for any other. */
export function questionOptionLines(question: RelayQuestionShape): string[] {
    return native().relayQuestionOptionLines(nativeQuestion(question));
}

export interface RelayFailure {
    interruptionReason?: string;
    /** The request's last assistant turn; only an `Error: …` one counts. */
    content?: string;
    processError?: string;
    /** A later user turn closes the request, so `processError` is not its own. */
    closed: boolean;
}

/**
 * The failure text a chat may see: the error itself when it is one of
 * `safeTexts`, a provider limit with its reset time, or a fixed text.
 */
export function relayFailureMessage(failure: RelayFailure, safeTexts: readonly string[]): string {
    return native().relayFailureMessage(failure, [...safeTexts]);
}
