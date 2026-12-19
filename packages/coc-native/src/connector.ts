/**
 * The messaging connectors' text logic: the command grammar shared by Teams
 * and WhatsApp (parsing and the help built from the same spec table), and
 * WhatsApp's message layouts and chunking.
 *
 * Synchronous, as the `coc-connector` TypeScript it replaced was; answers are
 * pinned to that code by `rust/core/tests/connector.rs`. There is no
 * JavaScript fallback. `coc-connector` re-exports these under their old names.
 *
 * Grammar rules (see the Rust `connector::commands` module for the full list):
 * case-insensitive; the leading `/` is optional except for the `/ask`,
 * `/autopilot` and `/ralph` mode prefixes; `[chatid] message` targets a chat;
 * any other `/word` is `invalid`; platform-limited commands parse and show in
 * help only for the platform named.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type MessagingChatMode = 'ask' | 'autopilot' | 'ralph' | 'sentinel';
export type MessagingPlatform = 'teams' | 'whatsapp';

export type MessagingCommand =
    | { type: 'list-repos' | 'list-remotes' | 'create-topic' | 'help' | 'quota' | 'git-status'; args: '' }
    | { type: 'select-repo' | 'select-topic'; args: string }
    /**
     * `args` is an optional remote repo ref (`n.m` or `name@server`); empty lists
     * local topics. `verbose` (`-v`) shows topic ids.
     */
    | { type: 'list-topics'; args: string; verbose?: boolean }
    /** `args` is optional custom instructions that focus the summary. */
    | { type: 'compact'; args: string }
    /** `mode` is undefined for plain text: keep the chat's current mode. */
    | { type: 'chat'; args: string; mode?: MessagingChatMode }
    | { type: 'chat-explicit'; chatId: string; args: string; mode?: MessagingChatMode }
    | { type: 'invalid'; args: string };

export type MessagingControlCommand = Extract<MessagingCommand, { type: 'list-repos' | 'list-remotes' | 'list-topics' | 'create-topic' | 'help' | 'quota' | 'git-status' | 'select-repo' | 'select-topic' | 'compact' }>;

export interface MessagingHelpCommandSpec {
    group: string;
    usage: string;
    summary: string;
    example?: string;
}

/** A built-in control command's help entry; its grammar lives in Rust. */
export interface MessagingCommandSpec extends MessagingHelpCommandSpec {
    type: MessagingControlCommand['type'];
    /** Only these connectors parse and advertise the command; all when unset. */
    platforms?: readonly MessagingPlatform[];
}

export interface MessagingModeSpec {
    mode: MessagingChatMode;
    summary: string;
}

export interface MessagingHelpFormat {
    strong?: (text: string) => string;
    code?: (text: string) => string;
    escape?: (text: string) => string;
    /** Includes this connector's platform-limited commands. */
    platform?: MessagingPlatform;
    /** A Teams channel with a fixed repo and Sentinel does not support selection. */
    fixedTeamsChannel?: boolean;
}

export interface WhatsAppOutbound {
    role: string;
    agent: string;
    repo: string;
    title: string;
    content: string;
    userName?: string;
}

export interface WhatsAppQuestion {
    progress?: string;
    question: string;
    options: string[];
    draft?: string;
    hint: string;
}

/** The exact addon slice the connector capability requires. */
export interface NativeConnectorAddon {
    parseMessagingCommand: typeof Bindings.parseMessagingCommand;
    messagingCommandSpecs: typeof Bindings.messagingCommandSpecs;
    messagingModeSpecs: typeof Bindings.messagingModeSpecs;
    messagingHelpSegments: typeof Bindings.messagingHelpSegments;
    messagingHelpCommandSegments: typeof Bindings.messagingHelpCommandSegments;
    formatWhatsAppOutbound: typeof Bindings.formatWhatsAppOutbound;
    formatWhatsAppQuestion: typeof Bindings.formatWhatsAppQuestion;
    chunkWhatsAppText: typeof Bindings.chunkWhatsAppText;
    stripWhatsAppGlobalPrefix: typeof Bindings.stripWhatsAppGlobalPrefix;
    isRasterImageMimeType: typeof Bindings.isRasterImageMimeType;
    hasRasterImageSignature: typeof Bindings.hasRasterImageSignature;
    validateWhatsAppMedia: typeof Bindings.validateWhatsAppMedia;
    imageDownloadErrorMessage: typeof Bindings.imageDownloadErrorMessage;
    whatsAppMediaErrorMessage: typeof Bindings.whatsAppMediaErrorMessage;
    whatsAppBotStatus: typeof Bindings.whatsAppBotStatus;
}

const FUNCTIONS = [
    'parseMessagingCommand', 'messagingCommandSpecs', 'messagingModeSpecs', 'messagingHelpSegments',
    'messagingHelpCommandSegments', 'formatWhatsAppOutbound', 'formatWhatsAppQuestion', 'chunkWhatsAppText',
    'stripWhatsAppGlobalPrefix', 'isRasterImageMimeType', 'hasRasterImageSignature', 'validateWhatsAppMedia',
    'imageDownloadErrorMessage', 'whatsAppMediaErrorMessage', 'whatsAppBotStatus',
] as const;

function isConnectorAddon(addon: unknown): addon is NativeConnectorAddon {
    const candidate = addon as NativeConnectorAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the connector capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeConnector(): NativeConnectorAddon {
    const addon = loadNativeAddon();
    if (isConnectorAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the connector capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeConnectorStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isConnectorAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the connector capability`,
    };
}

/** Parse one inbound message with the shared command grammar. */
export function parseMessagingCommand(
    text: string, platform?: MessagingPlatform, options?: { fixedTeamsChannel?: boolean },
): MessagingCommand {
    const parsed = loadNativeConnector().parseMessagingCommand(text, platform, options?.fixedTeamsChannel);
    const mode = parsed.mode as MessagingChatMode | undefined;
    switch (parsed.type) {
        case 'chat': return { type: 'chat', args: parsed.args, mode };
        case 'chat-explicit': return { type: 'chat-explicit', chatId: parsed.chatId ?? '', args: parsed.args, mode };
        case 'list-topics': return { type: 'list-topics', args: parsed.args, verbose: parsed.verbose ?? false };
        default: return { type: parsed.type, args: parsed.args } as MessagingCommand;
    }
}

export function isMessagingControlCommand(command: MessagingCommand): command is MessagingControlCommand {
    return command.type !== 'chat' && command.type !== 'chat-explicit' && command.type !== 'invalid';
}

/** Every built-in control command, in parse and help order. */
export function messagingCommandSpecs(): MessagingCommandSpec[] {
    return loadNativeConnector().messagingCommandSpecs().map(spec => ({
        type: spec.type as MessagingCommandSpec['type'],
        group: spec.group,
        usage: spec.usage,
        summary: spec.summary,
        ...(spec.example !== undefined && spec.example !== null ? { example: spec.example } : {}),
        ...(spec.platforms ? { platforms: spec.platforms as MessagingPlatform[] } : {}),
    }));
}

/** The chat mode prefixes, in help order. */
export function messagingModeSpecs(): MessagingModeSpec[] {
    return loadNativeConnector().messagingModeSpecs().map(spec => ({ mode: spec.mode as MessagingChatMode, summary: spec.summary }));
}

function renderHelp(segments: Bindings.NativeHelpSegment[], format: MessagingHelpFormat): string {
    const plain = (text: string) => text;
    const escape = format.escape ?? plain;
    return segments.map(segment => {
        switch (segment.style) {
            case 'escape': return escape(segment.text);
            case 'strong': return (format.strong ?? (segment.escapeFallback ? escape : plain))(segment.text);
            case 'code': return (format.code ?? (segment.escapeFallback ? escape : plain))(segment.text);
            default: return segment.text;
        }
    }).join('');
}

/** Reusable grouped layout for consumers with their own command grammar. */
export function formatMessagingHelpCommands(
    specs: readonly MessagingHelpCommandSpec[], format: MessagingHelpFormat = {},
): string {
    const native = specs.map(spec => ({
        group: spec.group, usage: spec.usage, summary: spec.summary, example: spec.example || undefined,
    }));
    return renderHelp(loadNativeConnector().messagingHelpCommandSegments(native), format);
}

/** Grouped help; Teams supplies Markdown styling, WhatsApp native bold headings. */
export function formatMessagingHelp(format: MessagingHelpFormat = {}): string {
    return renderHelp(loadNativeConnector().messagingHelpSegments(format.platform, format.fixedTeamsChannel), format);
}

/** Bold sender, agent/repo/title lines, then the message. */
export function formatWhatsAppOutbound(opts: WhatsAppOutbound): string {
    return loadNativeConnector().formatWhatsAppOutbound({
        role: opts.role, agent: opts.agent, repo: opts.repo, title: opts.title || '', content: opts.content,
        userName: opts.userName || undefined,
    });
}

/** Phone-readable question: bold question, one option per line, then the reply hint. */
export function formatWhatsAppQuestion(q: WhatsAppQuestion): string {
    return loadNativeConnector().formatWhatsAppQuestion({
        progress: q.progress || undefined, question: q.question, options: q.options, draft: q.draft, hint: q.hint,
    });
}

/**
 * Split on natural boundaries when possible, retaining every character of the
 * message. `limit` counts UTF-16 code units, as `String.length` does; a
 * surrogate pair is never split.
 */
export function chunkWhatsAppText(text: string, limit = 4096): string[] {
    if (!Number.isSafeInteger(limit) || limit < 2) throw new RangeError('Invalid WhatsApp chunk size');
    if (!text) return [];
    return loadNativeConnector().chunkWhatsAppText(text, limit);
}

/** Container bridge's account-wide session prefix, kept separate from CoC commands. */
export function stripWhatsAppGlobalPrefix(text: string): string | null {
    return loadNativeConnector().stripWhatsAppGlobalPrefix(text) ?? null;
}

/** Whether the MIME type names a PNG, JPEG, GIF or WebP image (lowercase). */
export function isRasterImageMimeType(mimeType: string): boolean {
    return loadNativeConnector().isRasterImageMimeType(mimeType);
}

/** Whether the bytes start with the signature of the declared raster type. */
export function hasRasterImageSignature(mimeType: string, data: Buffer): boolean {
    return loadNativeConnector().hasRasterImageSignature(mimeType, data);
}

/** `invalid` or `size-limit` for an outbound attachment that must not be sent. */
export function validateWhatsAppMedia(bytes: Buffer, filename: string, mimeType: string): 'invalid' | 'size-limit' | null {
    return loadNativeConnector().validateWhatsAppMedia(bytes, filename, mimeType) as 'invalid' | 'size-limit' | null;
}

/** User-safe text of an image download error code. */
export function imageDownloadErrorMessage(code: string): string {
    return loadNativeConnector().imageDownloadErrorMessage(code) ?? 'Could not download the image. Send the image again.';
}

/** User-safe text of a WhatsApp attachment error code. */
export function whatsAppMediaErrorMessage(code: string): string {
    return loadNativeConnector().whatsAppMediaErrorMessage(code) ?? 'WhatsApp attachment send failed; delivery is unknown.';
}

/** The WhatsApp bot status for a connector status. */
export function whatsAppBotStatus(status: string): string {
    return loadNativeConnector().whatsAppBotStatus(status);
}
