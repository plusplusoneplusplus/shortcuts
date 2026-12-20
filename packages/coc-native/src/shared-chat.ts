import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';
import type { AttachedFileBlock, ChatTitleSource, SseFrame, SseBuffer } from './generated-chat-types';

export * from './generated-chat-types';

const FUNCTIONS = [
    'sharedChatConstants', 'visiblePromptText', 'buildPromptPreview', 'stripAttachedFileBlocks',
    'attachedFileBlocks', 'chatDisplayTitle', 'parseSseBlock', 'parseSseBuffer',
] as const;

export type NativeSharedChatAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isSharedChatAddon(addon: unknown): addon is NativeSharedChatAddon {
    const candidate = addon as NativeSharedChatAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeSharedChat(): NativeSharedChatAddon {
    const addon = loadNativeAddon();
    if (isSharedChatAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the shared chat capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeSharedChatStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isSharedChatAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing shared chat capability' };
}

export function visiblePromptText(text: string | null | undefined): string {
    return loadNativeSharedChat().visiblePromptText(text);
}

export function buildPromptPreview(text: string | null | undefined): string {
    return loadNativeSharedChat().buildPromptPreview(text);
}

export function stripAttachedFileBlocks(text: string): string {
    return loadNativeSharedChat().stripAttachedFileBlocks(text);
}

export function attachedFileBlocks(text: string | null | undefined): AttachedFileBlock[] {
    return loadNativeSharedChat().attachedFileBlocks(text);
}

export function chatDisplayTitle(source: ChatTitleSource | null | undefined): string {
    return loadNativeSharedChat().chatDisplayTitle(source);
}

function frameFields(frame: SseFrame): SseFrame {
    return { event: frame.event ?? undefined, data: frame.data, id: frame.id ?? undefined };
}

export function parseSseBlock(block: string): SseFrame | null {
    const frame = loadNativeSharedChat().parseSseBlock(block);
    return frame ? frameFields(frame) : null;
}

export function parseSseBuffer(buffer: string): SseBuffer {
    const parsed = loadNativeSharedChat().parseSseBuffer(buffer);
    return { frames: parsed.frames.map(frameFields), rest: parsed.rest };
}
