/**
 * FileViewer — picks one rendering for a loaded blob: rendered markdown (only when the host opts in with
 * `markdown="toggle"`), image, binary placeholder, or Monaco. Every capability is opt-in by prop, so a host renders
 * exactly what it rendered before moving here. Loading/error chrome stays with the host.
 */
import type { ReactNode } from 'react';
import type { editor as monacoEditor } from 'monaco-editor';
import { MarkdownFileView, isMarkdownFile } from './MarkdownFileView';
import { MonacoFileEditor, getMonacoLanguage, type EditorModelMountContext, type MonacoFileEditorProps } from './MonacoFileEditor';
import type { FileBlob, LineRange } from './types';
import type { ResolveImageSrc } from '../../../shared/markdown/safeHtml';
import { tr } from '../../../i18n';

export interface FileViewerProps {
    /** The bytes to show. `content` is already truncated/edited by the host. */
    selectionContext?: MonacoFileEditorProps['selectionContext'];
    blob: FileBlob;
    /** Used to derive the Monaco language and to detect markdown. */
    fileName: string;
    /** Optional server-reported language hint (helps detect markdown). */
    language?: string;
    /** `changes` is Monaco's own change list; hosts that mirror text ignore it. */
    onChange?: (value: string, changes: readonly monacoEditor.IModelContentChange[]) => void;
    onSave?: () => void;
    readOnly?: boolean;
    /**
     * Diagnostics for the Monaco branch, forwarded verbatim. Only a host that has decided this blob is a live repo
     * document passes them; the markdown, image and binary branches have no editor to publish into.
     */
    markers?: readonly monacoEditor.IMarkerData[];
    /**
     * Handed the live editor, `monaco` namespace and text model for the Monaco branch, so a host that has decided
     * this blob is a live repo document can register language providers and editor listeners against exactly that
     * model. The other branches have no editor, so they never call it.
     */
    onModelMount?: (context: EditorModelMountContext) => (() => void) | void;
    /** Line range to highlight + centre (from a `:line` / `:start-end` ref). */
    highlightRange?: LineRange | null;
    /** One-based line to scroll into view only (from a content-search hit). */
    revealLine?: number;
    /** One-based column within `revealLine` for the cursor. */
    revealColumn?: number;
    /** Changes when the same `revealLine` should be revealed again — see `MonacoFileEditor`. */
    revealNonce?: number;
    /** `'off'` (the default) renders markdown as source in Monaco, like any other file. */
    markdown?: 'off' | 'toggle';
    /** Loads relative images in rendered markdown. */
    resolveImage?: ResolveImageSrc;
    /** Test id for the Monaco container, which differs per host. */
    codeTestId?: string;
    /** Host actions shown under the binary placeholder's message; no other branch renders them. */
    binaryActions?: ReactNode;
}

/** Human-readable byte count for the binary placeholder. */
export function formatFileSize(bytes: number): string {
    if (bytes < 1024) return tr('shared.bytesBytes', { bytes });
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function FileViewer({
    selectionContext, blob, fileName, language, onChange, onSave, readOnly,
    highlightRange, revealLine, revealColumn, revealNonce, markdown = 'off', resolveImage, codeTestId, markers, onModelMount, binaryActions,
}: FileViewerProps) {
    if (blob.encoding === 'base64') {
        return blob.mimeType.startsWith('image/') ? (
            <div className="flex items-center justify-center p-4 h-full" data-testid="preview-image">
                <img
                    src={`data:${blob.mimeType};base64,${blob.content}`}
                    alt={fileName}
                    className="max-w-full max-h-[80vh] object-contain"
                />
            </div>
        ) : (
            <div className="flex flex-col items-center justify-center gap-2 h-full text-sm text-ink-faint" data-testid="preview-binary">
                <span className="text-2xl">📄</span>
                <span>{tr('shared.binaryFileCount', { count: formatFileSize(blob.content.length) })}</span>
                {binaryActions}
            </div>
        );
    }

    if (!blob.invalidUtf8 && markdown === 'toggle' && isMarkdownFile(fileName, language)) {
        return (
            <MarkdownFileView
                content={blob.content}
                range={highlightRange}
                codeTestId={codeTestId}
                resolveImage={resolveImage}
            />
        );
    }

    return (
        <div className="flex h-full w-full min-h-0 flex-col" data-testid={codeTestId}>
            {blob.invalidUtf8 && (
                <div className="shrink-0 px-3 py-1 text-xs text-ink-faint" data-testid="preview-invalid-utf8">
                    {tr('repoDetail.fileIsNotUtf8Text')}
                </div>
            )}
            <div className="min-h-0 flex-1">
                <MonacoFileEditor
                    selectionContext={selectionContext}
                    value={blob.content}
                    language={getMonacoLanguage(fileName)}
                    onChange={onChange}
                    onSave={blob.invalidUtf8 ? undefined : onSave}
                    readOnly={readOnly || blob.invalidUtf8}
                    highlightRange={highlightRange ?? null}
                    revealLine={revealLine}
                    revealColumn={revealColumn}
                    revealNonce={revealNonce}
                    markers={markers}
                    onModelMount={onModelMount}
                />
            </div>
        </div>
    );
}
