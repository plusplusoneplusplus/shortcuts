import { useCallback, useMemo, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { RichEditorCore } from '../../notes/editor/RichEditorCore';
import { markdownToHtml } from '../../notes/editor/noteMarkdown';
import { copyToClipboard } from '../../../utils/format';
import { MarkdownView } from '../../../shared/MarkdownView';
import { chatMarkdownToHtml } from '../../chat/conversation/markdownHtml';
import { isMermaidPasteResource, readPasteSnapshot } from './unifiedPasteTabs';
import { tr } from '../../../../i18n';

export interface UnifiedPasteTabProps {
    scopeWorkspaceId: string;
    resourceId: string;
}

function MermaidDiagramTab({ source }: { source: string }) {
    const html = useMemo(() => chatMarkdownToHtml('```mermaid\n' + source + '\n```'), [source]);
    return (
        <div className="unified-mermaid-tab h-full min-h-0 overflow-auto p-3" data-testid="unified-mermaid-tab">
            <MarkdownView html={html} />
        </div>
    );
}

export function UnifiedPasteTab({ scopeWorkspaceId, resourceId }: UnifiedPasteTabProps) {
    const content = readPasteSnapshot(scopeWorkspaceId, resourceId);
    const isMermaid = isMermaidPasteResource(resourceId);
    const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
    const hydrate = useCallback((editor: Editor) => {
        editor.commands.setContent(markdownToHtml(content ?? ''), { emitUpdate: false });
    }, [content]);

    if (content === undefined) {
        return <div className="p-4 text-sm">{isMermaid ? tr('repoDetail.thisDiagramIsNoLongerAvailable') : tr('repoDetail.thisPastedTextIsNoLonger')}</div>;
    }
    if (isMermaid) return <MermaidDiagramTab source={content} />;

    const copy = async () => {
        try {
            await copyToClipboard(content);
            setCopyState('copied');
        } catch {
            setCopyState('error');
        }
    };

    return (
        <div className="flex h-full min-h-0 flex-col" data-testid="unified-paste-tab">
            <div className="flex shrink-0 items-center gap-2 border-b border-[#e5e5e5] px-2 py-1 text-xs dark:border-[#333]">
                <button type="button" onClick={() => void copy()}
                    className="rounded px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10">
                    {tr('repoDetail.copyFullContent')}
                </button>
                <span role="status">{copyState === 'copied' ? tr('common.copied') : copyState === 'error' ? tr('repoDetail.couldNotCopy') : ''}</span>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-4">
                <RichEditorCore readOnly placeholder="" onEditorReady={hydrate} />
            </div>
        </div>
    );
}
