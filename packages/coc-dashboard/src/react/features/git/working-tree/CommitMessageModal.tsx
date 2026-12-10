/**
 * CommitMessageModal — commit the working-tree changes with an AI-drafted message.
 *
 * Opening the dialog asks the server for a Conventional Commits message for the
 * changes the commit will take (staged files when any are staged, otherwise
 * every change including untracked). The message stays editable, can be
 * regenerated, and can be typed by hand when generation fails. Commit errors
 * keep the dialog open with the message intact.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Spinner } from '../../../ui';

export type CommitMode = 'staged' | 'all';

export interface CommitScope {
    mode: CommitMode;
    fileCount: number;
}

export interface GeneratedCommitMessage extends CommitScope {
    message: string;
}

interface CommitMessageModalProps {
    /** Best local guess of the commit scope, shown until the server answers. */
    initialScope: CommitScope;
    /** Ask the server for an AI-generated message. Rejections may carry `body: { mode, fileCount }`. */
    generate: () => Promise<GeneratedCommitMessage>;
    /** Create the commit. Rejects with the git error to show in the dialog. */
    commit: (message: string) => Promise<void>;
    onCancel: () => void;
}

/** One-line description of what the commit will take. */
export function describeCommitScope({ mode, fileCount }: CommitScope): string {
    const files = `${fileCount} file${fileCount === 1 ? '' : 's'}`;
    return mode === 'staged'
        ? `Commits the ${files} you staged. Unstaged and untracked changes stay as they are.`
        : `Nothing is staged, so all ${files} (including untracked) will be staged and committed.`;
}

function scopeFromError(err: unknown): CommitScope | null {
    const body = (err as { body?: unknown } | null)?.body as Partial<CommitScope> | undefined;
    if (body && (body.mode === 'staged' || body.mode === 'all') && typeof body.fileCount === 'number') {
        return { mode: body.mode, fileCount: body.fileCount };
    }
    return null;
}

function errorText(err: unknown, fallback: string): string {
    const message = (err as { message?: unknown } | null)?.message;
    return typeof message === 'string' && message ? message : fallback;
}

export function CommitMessageModal({ initialScope, generate, commit, onCancel }: CommitMessageModalProps) {
    const [scope, setScope] = useState<CommitScope>(initialScope);
    const [message, setMessage] = useState('');
    const [generating, setGenerating] = useState(false);
    const [generateError, setGenerateError] = useState<string | null>(null);
    const [committing, setCommitting] = useState(false);
    const [commitError, setCommitError] = useState<string | null>(null);

    const textareaRef = useRef<HTMLTextAreaElement>(null);
    // Only the newest generation may fill the textarea, and never after unmount.
    const requestRef = useRef(0);
    useEffect(() => () => { requestRef.current++; }, []);

    const runGenerate = useCallback(() => {
        const request = ++requestRef.current;
        setGenerating(true);
        setGenerateError(null);
        generate()
            .then(result => {
                if (request !== requestRef.current) return;
                setMessage(result.message);
                setScope({ mode: result.mode, fileCount: result.fileCount });
            })
            .catch(err => {
                if (request !== requestRef.current) return;
                const errScope = scopeFromError(err);
                if (errScope) setScope(errScope);
                setGenerateError(errorText(err, 'Could not generate a commit message.'));
            })
            .finally(() => {
                if (request !== requestRef.current) return;
                setGenerating(false);
                textareaRef.current?.focus();
            });
    }, [generate]);

    // Generate once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => { runGenerate(); }, []);

    const canCommit = message.trim().length > 0 && !generating && !committing;

    const handleCommit = async () => {
        if (!canCommit) return;
        setCommitting(true);
        setCommitError(null);
        try {
            await commit(message);
        } catch (err) {
            setCommitError(errorText(err, 'Commit failed.'));
            setCommitting(false);
        }
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Escape' && !committing) {
            e.stopPropagation();
            onCancel();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void handleCommit();
        }
    };

    const dialog = (
        <div
            data-testid="commit-message-modal"
            className="fixed inset-0 z-[10020] flex items-center justify-center bg-black/50"
            onKeyDown={handleKeyDown}
            onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget && !committing) onCancel(); }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby="commit-message-modal-title"
                className="bg-[var(--vscode-editor-background,#1e1e1e)] border border-[var(--vscode-panel-border,#333)] rounded-md shadow-xl w-[560px] max-w-full mx-4 p-5 flex flex-col gap-3"
            >
                <h2 id="commit-message-modal-title" className="text-sm font-semibold text-[var(--vscode-foreground,#ccc)]">Commit Changes</h2>

                <p data-testid="commit-scope" className="text-xs text-[var(--vscode-descriptionForeground,#999)]">
                    {describeCommitScope(scope)}
                </p>

                <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2">
                        <label htmlFor="commit-message-textarea" className="text-xs text-[var(--vscode-descriptionForeground,#999)]">
                            Commit message
                        </label>
                        {generating && (
                            <span data-testid="commit-message-generating" className="inline-flex items-center gap-1 text-xs text-[var(--vscode-descriptionForeground,#999)]">
                                <Spinner size="sm" /> Generating with AI…
                            </span>
                        )}
                    </div>
                    <textarea
                        id="commit-message-textarea"
                        ref={textareaRef}
                        data-testid="commit-message-textarea"
                        value={message}
                        readOnly={generating}
                        onChange={(e) => { setMessage(e.target.value); setCommitError(null); }}
                        rows={10}
                        className="w-full px-2 py-1.5 text-sm rounded border border-[var(--vscode-input-border,#555)] bg-[var(--vscode-input-background,#3c3c3c)] text-[var(--vscode-input-foreground,#ccc)] outline-none focus:border-[#0078d4] resize-y font-mono"
                        placeholder={generating ? '' : 'type(scope): subject\n\nWhat changed and why.'}
                    />
                    {generateError && (
                        <span data-testid="commit-message-generate-error" className="text-xs text-[#f0ad4e]">
                            AI message failed: {generateError} You can type a message yourself.
                        </span>
                    )}
                    {commitError && (
                        <span data-testid="commit-message-commit-error" className="text-xs text-[#f44747] whitespace-pre-wrap break-words">
                            {commitError}
                        </span>
                    )}
                </div>

                <div className="flex items-center justify-between gap-2">
                    <button
                        data-testid="commit-message-regenerate-btn"
                        onClick={runGenerate}
                        disabled={generating || committing}
                        className="px-3 py-1.5 text-xs rounded border border-[var(--vscode-button-border,#555)] text-[var(--vscode-foreground,#ccc)] bg-transparent hover:bg-[var(--vscode-toolbar-hoverBackground,#2a2d2e)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        ↻ Regenerate
                    </button>
                    <div className="flex gap-2">
                        <button
                            data-testid="commit-message-cancel-btn"
                            onClick={onCancel}
                            disabled={committing}
                            className="px-3 py-1.5 text-xs rounded border border-[var(--vscode-button-border,#555)] text-[var(--vscode-foreground,#ccc)] bg-transparent hover:bg-[var(--vscode-toolbar-hoverBackground,#2a2d2e)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                            Cancel
                        </button>
                        <button
                            data-testid="commit-message-commit-btn"
                            onClick={() => void handleCommit()}
                            disabled={!canCommit}
                            title="Commit (Ctrl+Enter)"
                            className="px-3 py-1.5 text-xs rounded bg-[#0078d4] hover:bg-[#1a8ad4] text-white font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
                        >
                            {committing && <Spinner size="sm" />}
                            {committing ? 'Committing…' : 'Commit'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );

    // Portal so ancestor transforms/overflow in the git list cannot clip the overlay.
    return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}
