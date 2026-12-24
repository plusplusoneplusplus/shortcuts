import { INJECTED_PROMPT_BLOCK_TAGS, PROMPT_PREVIEW_MAX_LENGTH } from './generated-types';
import type { AttachedFileBlock, ChatTitleSource } from './generated-types';

export {
    ASK_USER_RESUME_BLOCK_TAG, RALPH_INSTRUCTIONS_BLOCK_TAG, INJECTED_PROMPT_BLOCK_TAGS,
    PROMPT_PREVIEW_MAX_LENGTH,
} from './generated-types';
export type { AttachedFileBlock, ChatTitleSource } from './generated-types';

/**
 * The user's own text from a stored prompt, prompt preview or user turn.
 *
 * Removes the injected blocks at the start of the text, in any order. A text
 * that starts with an injected block but has no closing tag is a preview cut
 * inside the block, so it holds no user text and the result is `''`. A quoted
 * block later in the user's own text is kept.
 */
function withoutInjectedPromptBlocks(text: string | null | undefined): string {
    let remaining = (text ?? '').trimStart();
    for (;;) {
        const tag = INJECTED_PROMPT_BLOCK_TAGS.find(candidate => remaining.startsWith(`<${candidate}>`));
        if (tag === undefined) break;
        const closingTag = `</${tag}>`;
        const closingStart = remaining.indexOf(closingTag, tag.length + 2);
        if (closingStart < 0) return '';
        remaining = remaining.slice(closingStart + closingTag.length).trimStart();
    }
    return remaining;
}

export function visiblePromptText(text: string | null | undefined): string {
    return stripAttachedFileBlocks(withoutInjectedPromptBlocks(text)).trim();
}

const ATTACHED_FILE_BLOCK = /<attached_file((?:\s+[a-z]+="[^"]*")*)>\n([\s\S]*?)\n<\/attached_file>/g;
const TRAILING_ATTACHED_FILES = /(?:\s*<attached_file(?:\s+[a-z]+="[^"]*")*>\n[\s\S]*?\n<\/attached_file>)+\s*$/;

const unescapeAttr = (value: string) => value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/**
 * The `<attached_file>` blocks at the end of a stored user prompt, in order:
 * the files the message carried (coc `buildTextAttachmentContext`).
 */
export function attachedFileBlocks(text: string | null | undefined): AttachedFileBlock[] {
    const tail = TRAILING_ATTACHED_FILES.exec(text ?? '')?.[0];
    if (!tail) return [];
    const blocks: AttachedFileBlock[] = [];
    for (const match of tail.matchAll(ATTACHED_FILE_BLOCK)) {
        const attrs: Record<string, string> = {};
        for (const [, key, value] of match[1].matchAll(/([a-z]+)="([^"]*)"/g)) attrs[key] = unescapeAttr(value);
        const path = attrs.path ?? '';
        const size = attrs.size !== undefined && /^\d+$/.test(attrs.size) ? Number(attrs.size) : -1;
        blocks.push({ name: attrs.name ?? '', path, type: attrs.type ?? '', size, content: path ? '' : match[2] });
    }
    return blocks;
}

/** Separate server-recorded attachment context without interpreting typed text as files. */
export function splitTurnFiles(content: string, attachmentContext?: string): { text: string; files: AttachedFileBlock[] } {
    if (!attachmentContext || !content.endsWith(attachmentContext)) return { text: content, files: [] };
    const files = attachedFileBlocks(attachmentContext);
    if (!files.length || files.some(file => !file.name)) return { text: content, files: [] };
    return { text: content.slice(0, -attachmentContext.length), files };
}

/** Visible text when the server knows which suffix it appended. */
export function visiblePromptTextWithContext(text: string | null | undefined, attachmentContext?: string): string {
    return withoutInjectedPromptBlocks(splitTurnFiles(text ?? '', attachmentContext).text).trim();
}

export function buildPromptPreviewWithContext(text: string | null | undefined, attachmentContext?: string): string {
    const visible = visiblePromptTextWithContext(text, attachmentContext)
        || splitTurnFiles(text ?? '', attachmentContext).files[0]?.name
        || '';
    return visible.length > PROMPT_PREVIEW_MAX_LENGTH
        ? visible.substring(0, PROMPT_PREVIEW_MAX_LENGTH - 3) + '...'
        : visible;
}

/** A stored user prompt without the `<attached_file>` blocks the server appended at its end. */
export function stripAttachedFileBlocks(text: string): string {
    const whole = text.replace(TRAILING_ATTACHED_FILES, '');
    if (whole !== text) return whole;
    // A preview cut inside the blocks: complete blocks, then one with no
    // closing tag up to the end. Nothing after the first block is user text.
    const first = /(?:^|\n\n)<attached_file\s/.exec(text);
    if (!first) return text;
    const block = /\s*<attached_file(?:\s+[a-z]+="[^"]*")*>\n[\s\S]*?\n<\/attached_file>/y;
    block.lastIndex = first.index;
    let at = first.index;
    while (block.exec(text)) at = block.lastIndex;
    const rest = text.slice(at).trimStart();
    return rest.startsWith('<attached_file') && !rest.includes('</attached_file>') ? text.slice(0, first.index) : text;
}

/**
 * The title to show for a chat: custom title, then generated title, then the
 * user's own prompt text. Returns `''` when none has visible text, so each
 * caller picks its own placeholder.
 */
export function chatDisplayTitle(source: ChatTitleSource | null | undefined): string {
    return source?.customTitle?.trim()
        || source?.title?.trim()
        || visiblePromptText(source?.promptPreview)
        // A message with only files: the first file's name.
        || attachedFileBlocks(source?.promptPreview)[0]?.name
        || '';
}

/**
 * The stored `promptPreview` for a prompt: the user's own text, cut to
 * {@link PROMPT_PREVIEW_MAX_LENGTH} characters. Injected blocks never count,
 * so a long style block can't push the user's words out of the preview.
 */
export function buildPromptPreview(prompt: string | null | undefined): string {
    const text = visiblePromptText(prompt);
    return text.length > PROMPT_PREVIEW_MAX_LENGTH
        ? text.substring(0, PROMPT_PREVIEW_MAX_LENGTH - 3) + '...'
        : text;
}
