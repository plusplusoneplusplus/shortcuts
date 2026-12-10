/**
 * MonacoFileEditor: the dashboard's file editor.
 *
 * Wraps monaco-kit's `CodeEditor` with what only CoC knows: the dashboard
 * theme, the language-server marker owner, and the chat selection-attach pill
 * for repository previews. Everything else (layout, controlled value, save,
 * reveal, highlight, markers, `onModelMount`) is `CodeEditor`'s.
 */

import { useCallback, useMemo, useRef } from 'react';
import type { editor as monacoEditor, Selection } from 'monaco-editor';
import {
    CodeEditor,
    type CodeEditorProps,
    type EditorModelMountContext as CodeEditorModelMountContext,
} from '@plusplusoneplusplus/monaco-kit';
import { MonacoSelectionAttachPill } from '../monaco/MonacoSelectionAttachPill';
import { createFileSelectionContextPayload } from '../../features/chat/sessionContextDrag';
import { useTheme } from '../../layout/ThemeProvider';
// A constant, from a module with no runtime Monaco or React dependency: the
// marker owner has to be the same string here and in the layer that builds the
// markers, so it lives in exactly one place.
import { LANGUAGE_MARKER_OWNER } from '../../features/language-servers/monacoBridge';

export { LANGUAGE_MARKER_OWNER };
export {
    COMPACT_EDITOR_OPTIONS,
    EDITOR_HIGHLIGHT_CLASS,
    buildHighlightDecorations,
    createEditorNavigationController,
    getMonacoLanguage,
    revealEditorLine,
    type EditorHighlightRange,
    type EditorNavigationController,
    type EditorNavigationReason,
    type EditorNavigationSnapshot,
    type MonacoNamespace,
} from '@plusplusoneplusplus/monaco-kit';

/** Owner identity a repository host gives an editor for selection attachments. */
export interface EditorSelectionContext {
    workspaceId: string;
    filePath: string;
    /** Concrete owner route; defaults to `workspaceId`. */
    destinationId?: string;
}

/** What a host is given when a model becomes available in this editor. */
export interface EditorModelMountContext extends CodeEditorModelMountContext {
    /** The editor's selection-attachment identity, so another view of the model attaches the same way. */
    selectionContext?: EditorSelectionContext;
}

/** File-selection payload for a Monaco selection, without a trailing line that has no selected characters. */
export function createEditorFileSelectionPayload(context: EditorSelectionContext, selection: Selection, model: monacoEditor.ITextModel) {
    return createFileSelectionContextPayload({
        sourceWorkspaceId: context.workspaceId,
        filePath: context.filePath,
        range: {
            start: selection.startLineNumber,
            end: selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
                ? selection.endLineNumber - 1 : selection.endLineNumber,
        },
        snippet: model.getValueInRange(selection),
    });
}

export interface MonacoFileEditorProps extends Omit<CodeEditorProps, 'theme' | 'markerOwner' | 'overlay' | 'onModelMount'> {
    /** Only repository preview hosts opt into selection attachments. */
    selectionContext?: EditorSelectionContext;
    /** As `CodeEditorProps.onModelMount`, with this editor's selection identity added. */
    onModelMount?: (context: EditorModelMountContext) => (() => void) | void;
}

function resolveIsDark(theme: 'auto' | 'dark' | 'light'): boolean {
    if (theme === 'dark') return true;
    if (theme === 'light') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function MonacoFileEditor({ selectionContext, onModelMount, ...props }: MonacoFileEditorProps) {
    const { theme } = useTheme();
    // Published with the model; a host keys its views by file identity, so
    // a mounted editor's attachment identity does not change under it.
    const selectionContextRef = useRef(selectionContext);
    selectionContextRef.current = selectionContext;
    const handleModelMount = useMemo(() => onModelMount
        ? (context: CodeEditorModelMountContext) => onModelMount({ ...context, selectionContext: selectionContextRef.current })
        : undefined, [onModelMount]);

    const contextWorkspaceId = selectionContext?.workspaceId;
    const contextFilePath = selectionContext?.filePath;
    const contextDestinationId = selectionContext?.destinationId;
    const buildSelectionPayload = useCallback((selection: Selection, model: monacoEditor.ITextModel) => {
        if (!contextWorkspaceId || !contextFilePath) return null;
        return createEditorFileSelectionPayload({ workspaceId: contextWorkspaceId, filePath: contextFilePath }, selection, model);
    }, [contextWorkspaceId, contextFilePath]);
    const overlay = useMemo(() => contextWorkspaceId
        ? (editor: monacoEditor.IStandaloneCodeEditor | null) => (
            <MonacoSelectionAttachPill
                editor={editor}
                workspaceId={contextWorkspaceId}
                destinationId={contextDestinationId}
                buildPayload={buildSelectionPayload}
                keepInView
            />
        )
        : undefined, [contextWorkspaceId, contextDestinationId, buildSelectionPayload]);

    return (
        <CodeEditor
            {...props}
            theme={resolveIsDark(theme) ? 'vs-dark' : 'vs'}
            markerOwner={LANGUAGE_MARKER_OWNER}
            overlay={overlay}
            onModelMount={handleModelMount}
        />
    );
}
