/** AmendMessageModal — inline editor modal for amending the HEAD commit message. */

import { useState, useEffect, useRef } from 'react';
import type { GitCommitItem } from '../commits/CommitList';
import { tr } from '../../../../i18n';
import { Tr } from '../../../../i18n/Tr';

interface AmendMessageModalProps {
    commit: GitCommitItem;
    onConfirm: (title: string, body: string) => void;
    onCancel: () => void;
    /** When true, only show the title input (no body textarea). */
    titleOnly?: boolean;
}

const TITLE_MAX_SOFT = 72;

export function AmendMessageModal({ commit, onConfirm, onCancel, titleOnly }: AmendMessageModalProps) {
    const [title, setTitle] = useState(() => commit.subject ?? '');
    const [body, setBody] = useState(() => commit.body ?? '');
    const [titleError, setTitleError] = useState<string | null>(null);

    const titleRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        titleRef.current?.focus();
        titleRef.current?.select();
    }, []);

    const handleConfirm = () => {
        if (!title.trim()) {
            setTitleError(tr('git.commitTitleIsRequired'));
            return;
        }
        onConfirm(title.trim(), body);
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Escape') {
            onCancel();
        }
    };

    return (
        <div
            data-testid="amend-message-modal"
            className="fixed inset-0 z-[10020] flex items-center justify-center bg-black/50"
            onKeyDown={handleKeyDown}
            onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}
        >
            <div className="bg-[var(--vscode-editor-background,#1e1e1e)] border border-[var(--vscode-panel-border,#333)] rounded-md shadow-xl w-[480px] max-w-full mx-4 p-5 flex flex-col gap-4">
                <h2 className="text-sm font-semibold text-[var(--vscode-foreground,#ccc)]">{titleOnly ? tr('git.amendCommitTitle') : tr('git.amendCommitMessage')}</h2>

                <div className="flex flex-col gap-1">
                    <label className="text-xs text-[var(--vscode-descriptionForeground,#999)]">
                        {tr('git.title')}{title.length > TITLE_MAX_SOFT && (
                        <span className="ml-2 text-[#f0ad4e]">{tr('git.countCharsGitConventionRecommendsTitle', { count: title.length, TITLE_MAX_SOFT })}</span>
                        )}
                    </label>
                    <input
                        ref={titleRef}
                        data-testid="amend-title-input"
                        type="text"
                        value={title}
                        onChange={(e) => { setTitle(e.target.value); setTitleError(null); }}
                        className={`w-full px-2 py-1.5 text-sm rounded border bg-[var(--vscode-input-background,#3c3c3c)] text-[var(--vscode-input-foreground,#ccc)] outline-none ${titleError ? 'border-[#f44747]' : 'border-[var(--vscode-input-border,#555)]'} focus:border-[#5b4bdb]`}
                        placeholder={tr('git.commitTitle')}
                    />
                    {titleError && (
                        <span data-testid="amend-title-error" className="text-xs text-[#f44747]">{titleError}</span>
                    )}
                </div>

                {!titleOnly && (
                <div className="flex flex-col gap-1">
                    <label className="text-xs text-[var(--vscode-descriptionForeground,#999)]"><Tr k="git.bodyOptional" tags={{ span: <span className="opacity-60" /> }} /></label>
                    <textarea
                        data-testid="amend-body-textarea"
                        value={body}
                        onChange={(e) => setBody(e.target.value)}
                        rows={5}
                        className="w-full px-2 py-1.5 text-sm rounded border border-[var(--vscode-input-border,#555)] bg-[var(--vscode-input-background,#3c3c3c)] text-[var(--vscode-input-foreground,#ccc)] outline-none focus:border-[#5b4bdb] resize-y font-mono"
                        placeholder={tr('git.extendedDescriptionOptional')}
                    />
                </div>
                )}

                <div className="flex justify-end gap-2">
                    <button
                        data-testid="amend-cancel-btn"
                        onClick={onCancel}
                        className="px-3 py-1.5 text-xs rounded border border-[var(--vscode-button-border,#555)] text-[var(--vscode-foreground,#ccc)] bg-transparent hover:bg-[var(--vscode-toolbar-hoverBackground,#2a2d2e)] transition-colors"
                    >
                        {tr('common.cancel')}
                    </button>
                    <button
                        data-testid="amend-confirm-btn"
                        onClick={handleConfirm}
                        className="px-3 py-1.5 text-xs rounded bg-[#5b4bdb] hover:bg-[#1a8ad4] text-white font-medium transition-colors"
                    >
                        {tr('git.amend')}
                    </button>
                </div>
            </div>
        </div>
    );
}
