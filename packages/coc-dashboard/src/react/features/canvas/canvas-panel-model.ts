/**
 * Pure helpers behind the canvas panel — prompt/message composition, canvas
 * type detection, download naming, and markdown fencing.
 *
 * Nothing here touches React, the DOM, or the API client, so the panel's
 * text-shaped decisions are unit-testable without rendering a canvas.
 */

import type { CanvasComment } from '@plusplusoneplusplus/coc-shared/coc';
import { canvasIdOf, canvasLanguageOf, canvasTypeOf, revisionOf, type CanvasDoc } from './canvasRecords';
import { getMonacoLanguage } from '../repo-detail/explorer/MonacoFileEditor';
import { tr } from '../../../i18n';

export type ViewMode = 'preview' | 'edit';
export type SaveState = 'idle' | 'saving' | 'saved' | 'conflict' | 'error';

export const AUTOSAVE_DELAY_MS = 800;

/** How a prompt names the record: Kusto stays a canvas, everything editable here is an artifact. */
function describeRecord(canvas: CanvasDoc): string {
    const id = canvasIdOf(canvas);
    return canvasTypeOf(canvas) === 'kusto'
        ? `Kusto canvas "${canvas.name}" (canvasId: ${id}, revision ${revisionOf(canvas)})`
        : `artifact "${canvas.name}" (artifactId: ${id}, revision ${revisionOf(canvas)})`;
}

export function buildAskAiPrompt(canvas: CanvasDoc, selection: string): string {
    return `Regarding this selection from ${describeRecord(canvas)}:\n\n"""\n${selection}\n"""\n\n`;
}

export function buildCommentsMessage(canvas: CanvasDoc, comments: CanvasComment[]): string {
    const lines = comments.map((c, i) => `${i + 1}. [${c.id}] ${c.selectedText ? `On "${c.selectedText}"` : 'On the whole document'}: ${c.comment}`);
    const apply = canvasTypeOf(canvas) === 'kusto'
        ? 'Apply the requested changes with kusto_query (use read_canvas first if you need the current query).'
        : 'Apply the requested changes with write_artifact (use read_artifact first if you need the current content).';
    const reply = canvasTypeOf(canvas) === 'kusto'
        ? ''
        : ' Then answer each comment with reply_artifact_comment (its id is in brackets), with resolve set once it is addressed.';
    return `Please address these comments on ${describeRecord(canvas)}:\n\n${lines.join('\n')}\n\n${apply}${reply}`;
}

/** Resolve a Monaco language id from a stored canvas language hint. */
export function monacoLanguageFor(language: string | undefined): string {
    if (!language) return 'plaintext';
    const viaExtension = getMonacoLanguage(`canvas.${language}`);
    return viaExtension !== 'plaintext' ? viaExtension : language;
}

const LANGUAGE_TO_FILE_EXT: Record<string, string> = {
    typescript: 'ts', javascript: 'js', python: 'py', shell: 'sh', bash: 'sh',
    csharp: 'cs', cpp: 'cpp', ruby: 'rb', rust: 'rs', go: 'go', java: 'java',
    kotlin: 'kt', php: 'php', powershell: 'ps1', markdown: 'md', svg: 'svg',
};

/** A code record shown as an SVG: tagged `svg`, or untagged / XML content that starts with an SVG root. */
export function isSvgCode(type: string, language: string | undefined, content: string): boolean {
    if (type !== 'code') return false;
    language = language?.trim().toLowerCase();
    return language === 'svg'
        || ((!language || language === 'xml') && content.trimStart().startsWith('<svg'));
}

export function isSvgCodeCanvas(canvas: CanvasDoc): boolean {
    return isSvgCode(canvasTypeOf(canvas), canvasLanguageOf(canvas), canvas.content);
}

const IMAGE_MIME_TO_FILE_EXT: Record<string, string> = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
};

export function downloadFilenameFor(canvas: CanvasDoc): string {
    const slug = canvasIdOf(canvas).replace(/-[0-9a-f]{6}$/, '') || 'canvas';
    const type = canvasTypeOf(canvas);
    if (type === 'kusto') return `${slug}.json`;
    if (type === 'excalidraw') return `${slug}.excalidraw`;
    if (type === 'html') return `${slug}.html`;
    if (type === 'image') return `${slug}.${IMAGE_MIME_TO_FILE_EXT[canvas.document?.mimeType ?? ''] ?? 'png'}`;
    if (type !== 'code') return `${slug}.md`;
    if (isSvgCodeCanvas(canvas)) return `${slug}.svg`;
    const language = canvasLanguageOf(canvas) ?? '';
    return `${slug}.${LANGUAGE_TO_FILE_EXT[language] ?? (language || 'txt')}`;
}

/** The bytes and MIME type the "Download file" export writes. Images are stored as base64. */
export function downloadBlobPartsFor(canvas: CanvasDoc): { data: BlobPart; type: string } {
    const type = canvasTypeOf(canvas);
    if (type === 'image') {
        const binary = atob(canvas.content);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return { data: bytes, type: canvas.document?.mimeType || 'application/octet-stream' };
    }
    if (type === 'html') return { data: canvas.content, type: 'text/html;charset=utf-8' };
    return { data: canvas.content, type: isSvgCodeCanvas(canvas) ? 'image/svg+xml' : 'text/plain;charset=utf-8' };
}

/** Notes path a markdown canvas is saved to by the "Save to Notes" export. */
export function notesPathFor(canvas: CanvasDoc): string {
    const id = canvasIdOf(canvas);
    const slug = id.replace(/-[0-9a-f]{6}$/, '') || id;
    return `canvases/${slug}.md`;
}

/** Wrap raw code in a fenced block so the markdown pipeline highlights it. */
export function fenceCode(content: string, language: string | undefined): string {
    return `\`\`\`\`${language ?? ''}\n${content}\n\`\`\`\``;
}

export interface CanvasKind {
    isCode: boolean;
    /** A code canvas whose content is an SVG document — rendered, not fenced. */
    isSvg: boolean;
    isExcalidraw: boolean;
    isKusto: boolean;
    /** An HTML page artifact — rendered in a sandboxed iframe, edited as source. */
    isHtml: boolean;
    /** A raster image artifact — view-only. */
    isImage: boolean;
}

/**
 * Which render branch a canvas takes. `displayedContent` is the content on screen (an older revision while browsing
 * history), because SVG detection for an untagged code canvas depends on the content itself.
 */
export function canvasKind(canvas: CanvasDoc | null, displayedContent: string): CanvasKind {
    const type = canvas ? canvasTypeOf(canvas) : '';
    return {
        isCode: type === 'code',
        isSvg: Boolean(canvas && isSvgCode(type, canvasLanguageOf(canvas), displayedContent)),
        isExcalidraw: type === 'excalidraw',
        isKusto: type === 'kusto',
        isHtml: type === 'html',
        isImage: type === 'image',
    };
}

/**
 * Markdown source handed to the preview pipeline — empty for canvas types that render through their own view.
 *
 * Excalidraw scenes are host-rendered straight from their scene JSON (including history views). Kusto canvases always
 * render through KustoView, so the (up to 10k-row) serialized result JSON is never marked-parsed. Image artifacts are
 * base64 bytes; HTML artifacts fence their source for the Source view (the page itself renders in a sandboxed
 * iframe).
 */
export function previewMarkdownFor(
    kind: CanvasKind,
    canvas: CanvasDoc | null,
    displayedContent: string,
    viewingHistory: boolean,
): string {
    if (kind.isExcalidraw || kind.isKusto || kind.isImage || canvasTypeOf(canvas) === 'copilot-extension') return '';
    if (kind.isHtml) return fenceCode(displayedContent, 'html');
    return kind.isCode ? fenceCode(displayedContent, canvasLanguageOf(canvas)) : displayedContent;
}

/** Short save-status text shown in the header; empty when there is nothing to say. */
export function saveStatusLabel(saveState: SaveState, dirty: boolean): string {
    return saveState === 'saving' ? tr('common.saving')
        : saveState === 'saved' ? tr('canvas.saved')
        : saveState === 'conflict' ? tr('canvas.saveConflict')
        : saveState === 'error' ? tr('common.saveFailed')
        : dirty ? tr('canvas.unsavedEdits') : '';
}
