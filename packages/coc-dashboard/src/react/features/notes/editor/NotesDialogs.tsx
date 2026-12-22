import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Dialog } from '../../../ui/Dialog';
import { Button } from '../../../ui/Button';
import type { NoteDialog } from './useNotesContextMenu';
import { tr } from '../../../../i18n';
import { Tr } from '../../../../i18n/Tr';

const INVALID_NAME_CHARS = /[/\\:*?<>|"]/g;

function getInvalidChars(name: string): string[] {
    return [...new Set(name.match(INVALID_NAME_CHARS) ?? [])];
}

export interface NotesDialogsProps {
    dialog: NoteDialog | null;
    onClose: () => void;
    onCreateNode: (parentPath: string, name: string, type: 'notebook' | 'section' | 'page') => Promise<void>;
    onRenameNode: (oldPath: string, newPath: string) => Promise<void>;
    onDeleteNode: (path: string) => Promise<void>;
    /** Runs a confirmed bulk delete; reports its own failures. */
    onDeleteNodes: (paths: string[]) => Promise<void>;
    setSubmitting: (submitting: boolean) => void;
}

export function NotesDialogs({
    dialog,
    onClose,
    onCreateNode,
    onRenameNode,
    onDeleteNode,
    onDeleteNodes,
    setSubmitting,
}: NotesDialogsProps) {
    if (!dialog) return null;

    const { action, node } = dialog;

    if (action === 'delete') {
        return (
            <DeleteDialog
                nodeName={node.name}
                submitting={dialog.submitting}
                onClose={onClose}
                onConfirm={async () => {
                    setSubmitting(true);
                    try {
                        await onDeleteNode(node.path);
                        onClose();
                    } catch {
                        setSubmitting(false);
                    }
                }}
            />
        );
    }

    if (action === 'delete-selected' && dialog.bulk) {
        const { paths, skipped } = dialog.bulk;
        return (
            <DeleteDialog
                nodeName={tr('notes.countSelectedItems', { count: paths.length })}
                note={skipped.length > 0
                    ? tr('notes.protectedFoldersAreSkippedSkipped', { skipped: skipped.join(', ') })
                    : undefined}
                submitting={dialog.submitting}
                onClose={onClose}
                onConfirm={async () => {
                    setSubmitting(true);
                    try {
                        await onDeleteNodes(paths);
                    } finally {
                        onClose();
                    }
                }}
            />
        );
    }

    if (action === 'rename') {
        return (
            <InputDialog
                title={tr('common.rename')}
                label={tr('notes.newName')}
                initialValue={node.name}
                placeholder={tr('notes.enterNewName')}
                confirmLabel={tr('common.rename')}
                submitting={dialog.submitting}
                onClose={onClose}
                onConfirm={async (newName: string) => {
                    setSubmitting(true);
                    try {
                        const parentPath = node.path.includes('/') ? node.path.substring(0, node.path.lastIndexOf('/')) : '';
                        const newPath = parentPath ? `${parentPath}/${newName}` : newName;
                        await onRenameNode(node.path, newPath);
                        onClose();
                    } catch {
                        setSubmitting(false);
                    }
                }}
            />
        );
    }

    const createType = action === 'create-page' ? 'page' : action === 'create-section' ? 'section' : 'notebook';
    const titleMap: Record<string, string> = {
        'create-page': tr('notes.createPage'),
        'create-section': tr('notes.createSection'),
        'create-notebook': tr('notes.createNotebook'),
    };
    const title = titleMap[action] ?? tr('notes.create');

    return (
        <InputDialog
            title={title}
            label={tr('common.name')}
            initialValue=""
            placeholder={tr('notes.enterCreateTypeName', { createType })}
            confirmLabel={tr('common.create')}
            submitting={dialog.submitting}
            onClose={onClose}
            onConfirm={async (name: string) => {
                setSubmitting(true);
                try {
                    const parentPath = action === 'create-notebook' ? '' : node.path;
                    await onCreateNode(parentPath, name, createType);
                    onClose();
                } catch {
                    setSubmitting(false);
                }
            }}
        />
    );
}

/* ── Input Dialog ────────────────────────────────────────────────────── */

interface InputDialogProps {
    title: string;
    label: string;
    initialValue: string;
    placeholder: string;
    confirmLabel: string;
    submitting: boolean;
    onClose: () => void;
    onConfirm: (value: string) => void;
}

function InputDialog({
    title,
    label,
    initialValue,
    placeholder,
    confirmLabel,
    submitting,
    onClose,
    onConfirm,
}: InputDialogProps) {
    const [name, setName] = useState(initialValue);

    useEffect(() => {
        setName(initialValue);
    }, [initialValue]);

    const invalidChars = useMemo(() => getInvalidChars(name), [name]);
    const hasInvalidChars = invalidChars.length > 0;
    const trimmed = name.trim();
    const isValid = trimmed.length > 0 && !hasInvalidChars;

    const handleConfirm = useCallback(() => {
        if (isValid) onConfirm(trimmed);
    }, [isValid, trimmed, onConfirm]);

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                handleConfirm();
            }
        },
        [handleConfirm],
    );

    return (
        <Dialog
            open
            onClose={onClose}
            title={title}
            footer={
                <>
                    <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                    <Button
                        variant="primary"
                        loading={submitting}
                        disabled={!isValid}
                        onClick={handleConfirm}
                        data-testid="notes-dialog-confirm"
                    >
                        {confirmLabel}
                    </Button>
                </>
            }
        >
            <div className="flex flex-col gap-1">
                <label className="text-xs text-[#616161] dark:text-[#999]">{label}</label>
                <input
                    type="text"
                    className="w-full px-2 py-1.5 text-sm rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:border-[#5b4bdb]"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder={placeholder}
                    autoFocus
                    data-testid="notes-dialog-input"
                />
                {hasInvalidChars && (
                    <span className="text-xs text-red-500 dark:text-red-400" data-testid="notes-dialog-error">
                        {tr('notes.nameContainsInvalidCharactersValue', { value: invalidChars.map(c => `"${c}"`).join(', ') })}
                    </span>
                )}
            </div>
        </Dialog>
    );
}

/* ── Delete Confirmation Dialog ──────────────────────────────────────── */

interface DeleteDialogProps {
    nodeName: string;
    note?: string;
    submitting: boolean;
    onClose: () => void;
    onConfirm: () => void;
}

function DeleteDialog({ nodeName, note, submitting, onClose, onConfirm }: DeleteDialogProps) {
    return (
        <Dialog
            open
            onClose={onClose}
            title={tr('common.delete')}
            footer={
                <>
                    <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                    <Button
                        variant="danger"
                        loading={submitting}
                        onClick={onConfirm}
                        data-testid="notes-dialog-confirm"
                    >
                        {tr('common.delete')}
                    </Button>
                </>
            }
        ><Tr k="notes.areYouSureYouWantTo" vars={{ nodeName }} tags={{ b: <strong /> }} />{note && <p className="mt-2" data-testid="notes-dialog-note">{note}</p>}
        </Dialog>
    );
}

/* ── Add Comment Dialog ──────────────────────────────────────────────── */

const MAX_QUOTE_DISPLAY = 120;

export interface AddCommentDialogProps {
    open: boolean;
    quotedText: string;
    onConfirm: (text: string) => void;
    onClose: () => void;
}

export function AddCommentDialog({ open, quotedText, onConfirm, onClose }: AddCommentDialogProps) {
    const [text, setText] = useState('');
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // Reset text whenever the dialog opens
    useEffect(() => {
        if (open) {
            setText('');
            // Defer focus so the dialog is fully mounted in the DOM
            setTimeout(() => textareaRef.current?.focus(), 0);
        }
    }, [open]);

    const trimmed = text.trim();
    const isValid = trimmed.length > 0;

    const handleConfirm = useCallback(() => {
        if (isValid) onConfirm(trimmed);
    }, [isValid, trimmed, onConfirm]);

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleConfirm();
            }
        },
        [handleConfirm],
    );

    const displayQuote =
        quotedText.length > MAX_QUOTE_DISPLAY
            ? quotedText.slice(0, MAX_QUOTE_DISPLAY) + '…'
            : quotedText;

    return (
        <Dialog
            open={open}
            onClose={onClose}
            title={tr('notes.addComment2')}
            footer={
                <>
                    <Button variant="secondary" onClick={onClose} data-testid="add-comment-dialog-cancel">
                        {tr('common.cancel')}
                    </Button>
                    <Button
                        variant="primary"
                        disabled={!isValid}
                        onClick={handleConfirm}
                        data-testid="add-comment-dialog-confirm"
                    >
                        {tr('common.add')}
                    </Button>
                </>
            }
        >
            <div className="flex flex-col gap-3">
                {displayQuote && (
                    <div
                        className="text-xs italic text-[#666] dark:text-[#999] border-l-2 border-[#5b4bdb] pl-2 py-0.5 truncate"
                        data-testid="add-comment-dialog-quote"
                        title={quotedText}
                    >
                        {displayQuote}
                    </div>
                )}
                <textarea
                    ref={textareaRef}
                    className="w-full px-2 py-1.5 text-sm rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:border-[#5b4bdb] resize-none"
                    rows={4}
                    placeholder={tr('notes.addAComment')}
                    value={text}
                    onChange={e => setText(e.target.value)}
                    onKeyDown={handleKeyDown}
                    data-testid="add-comment-dialog-textarea"
                />
            </div>
        </Dialog>
    );
}

