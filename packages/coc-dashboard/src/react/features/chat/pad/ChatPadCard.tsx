/**
 * Chat Pad sticky note: floats at the top-right of the conversation and shows the chat's key → value rows. Row and
 * note text is plain, selectable text: clicking it does nothing, so the user can select and copy part of it. Editing
 * starts from the row's (or note's) pencil button. The user can copy, edit, add and delete rows and edit the note;
 * saves go through the pad's revision-checked PUT. A stale save reloads the pad and keeps the user's draft open in
 * the editor.
 */
import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import type { ChatPad, ChatPadRowInput } from '@plusplusoneplusplus/coc-shared/coc';
import { copyToClipboard } from '../../../utils/format';
import { BottomSheet } from '../../../ui/BottomSheet';
import type { ChatPadSaveResult } from './useChatPad';
import type { ChatPadViewMode } from './chat-pad-view-state';
import { tr } from '../../../../i18n';

export const PAD_MAX_KEY_LENGTH = 64;
export const PAD_MAX_VALUE_LENGTH = 2000;
export const PAD_FLASH_MS = 3000;
const COPIED_MS = 1500;
const CONFLICT_MESSAGE = tr('chat.thePadChangedWhileYouWere');

type Field = 'key' | 'value';
/** `rowId: null` is a new row added with "+ Add". */
interface RowDraft { rowId: string | null; key: string; value: string }

export interface ChatPadCardProps {
    pad: ChatPad;
    aiChangedRowIds: string[];
    aiWriteSeq: number;
    onSave: (rows: ChatPadRowInput[], note: string) => Promise<ChatPadSaveResult>;
    mode: ChatPadViewMode;
    onModeChange: (mode: ChatPadViewMode) => void;
    /** Show even when the pad is empty (user reopened it). */
    revealed?: boolean;
    /**
     * Mobile layout: a pill under the chat header that opens the pad as a
     * bottom sheet with the same controls. The sheet only opens on tap.
     */
    mobile?: boolean;
}

export function isChatPadEmpty(pad: ChatPad): boolean {
    return pad.rows.length === 0 && !pad.note.trim();
}

function toInputs(pad: ChatPad): ChatPadRowInput[] {
    return pad.rows.map(r => ({ id: r.id, key: r.key, value: r.value }));
}

export function ChatPadCard({ pad, aiChangedRowIds, aiWriteSeq, onSave, mode, onModeChange, revealed, mobile = false }: ChatPadCardProps) {
    const right = 16;
    const [sheetOpen, setSheetOpen] = useState(false);
    const [draft, setDraft] = useState<RowDraft | null>(null);
    const [noteDraft, setNoteDraft] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [flashIds, setFlashIds] = useState<string[]>([]);
    const [pulse, setPulse] = useState(false);
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const seqRef = useRef(aiWriteSeq);
    const cancelRef = useRef(false);
    const savingRef = useRef(false);
    const padRef = useRef(pad);
    padRef.current = pad;
    const changedRef = useRef(aiChangedRowIds);
    changedRef.current = aiChangedRowIds;

    useEffect(() => {
        if (aiWriteSeq === seqRef.current) return;
        seqRef.current = aiWriteSeq;
        setFlashIds(changedRef.current);
        setPulse(true);
        const flash = setTimeout(() => setFlashIds([]), PAD_FLASH_MS);
        const pulseTimer = setTimeout(() => setPulse(false), 1200);
        return () => { clearTimeout(flash); clearTimeout(pulseTimer); };
    }, [aiWriteSeq]);

    // Mobile: "Show pad" from the header opens the sheet directly.
    useEffect(() => {
        if (mobile && revealed) setSheetOpen(true);
    }, [mobile, revealed]);

    useEffect(() => {
        if (!copiedId) return;
        const t = setTimeout(() => setCopiedId(null), COPIED_MS);
        return () => clearTimeout(t);
    }, [copiedId]);

    const persist = async (rows: ChatPadRowInput[], note: string): Promise<boolean> => {
        if (savingRef.current) return false;
        savingRef.current = true;
        try {
            const result = await onSave(rows, note);
            if (result.ok) { setNotice(null); return true; }
            setNotice(result.conflict ? CONFLICT_MESSAGE : result.error);
            return false;
        } finally {
            savingRef.current = false;
        }
    };

    const commitRow = async () => {
        if (cancelRef.current) { cancelRef.current = false; return; }
        if (!draft) return;
        const key = draft.key.trim();
        const current = toInputs(padRef.current);
        const index = draft.rowId ? current.findIndex(r => r.id === draft.rowId) : -1;
        if (!key) {
            if (draft.rowId === null) { setDraft(null); return; }
            setNotice(tr('chat.aKeyCannotBeEmpty'));
            return;
        }
        if (index >= 0) {
            if (current[index].key === key && current[index].value === draft.value) { setDraft(null); return; }
            current[index] = { ...current[index], key, value: draft.value };
        } else {
            current.push({ key, value: draft.value });
        }
        if (await persist(current, padRef.current.note)) setDraft(null);
    };

    const commitNote = async () => {
        if (cancelRef.current) { cancelRef.current = false; return; }
        if (noteDraft === null) return;
        if (noteDraft === padRef.current.note) { setNoteDraft(null); return; }
        if (await persist(toInputs(padRef.current), noteDraft)) setNoteDraft(null);
    };

    const deleteRow = (rowId: string) => {
        void persist(toInputs(padRef.current).filter(r => r.id !== rowId), padRef.current.note);
    };

    const cancelEdits = () => {
        cancelRef.current = true;
        setDraft(null);
        setNoteDraft(null);
        setNotice(null);
    };

    const onEditorKeyDown = (event: KeyboardEvent<HTMLElement>, commit: () => void) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            cancelEdits();
        } else if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            commit();
        }
    };

    // Blur saves, except when focus moves to another input in the same row.
    const onRowBlur = (event: FocusEvent<HTMLElement>) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        void commitRow();
    };

    const startEdit = (rowId: string) => {
        const row = pad.rows.find(r => r.id === rowId);
        if (!row) return;
        cancelRef.current = false;
        setNotice(null);
        setDraft({ rowId, key: row.key, value: row.value });
    };

    const startNoteEdit = () => {
        cancelRef.current = false;
        setNotice(null);
        setNoteDraft(pad.note);
    };

    const copy = (rowId: string, value: string) => {
        copyToClipboard(value).then(() => setCopiedId(rowId)).catch(() => setNotice(tr('chat.couldNotCopyToTheClipboard')));
    };

    const editing = draft !== null || noteDraft !== null;
    if (mode === 'hidden') return null;
    if (isChatPadEmpty(pad) && !revealed && !editing && !sheetOpen) return null;

    const pill = (onOpen: () => void) => (
        <button
            type="button"
            className={`chat-pad-pill${pulse ? ' chat-pad-pulse' : ''}`}
            data-testid="chat-pad-pill"
            title={tr('chat.showChatPad')}
            style={{ right }}
            onClick={onOpen}
        >
            📌 {pad.rows.length}
        </button>
    );

    if (!mobile && mode === 'collapsed') return pill(() => onModeChange('expanded'));

    const renderEditor = (field: Field, value: string, autoFocus: boolean) => {
        const common = {
            'data-testid': `chat-pad-edit-${field}`,
            'aria-label': field === 'key' ? tr('chat.padKey') : tr('chat.padValue'),
            autoFocus,
            value,
            maxLength: field === 'key' ? PAD_MAX_KEY_LENGTH : PAD_MAX_VALUE_LENGTH,
            onChange: (e: { target: { value: string } }) => setDraft(d => (d ? { ...d, [field]: e.target.value } : d)),
            onKeyDown: (e: KeyboardEvent<HTMLElement>) => onEditorKeyDown(e, () => { void commitRow(); }),
        };
        return field === 'key'
            ? <input {...common} className="chat-pad-input chat-pad-key-input" placeholder={tr('chat.key')} />
            : <textarea {...common} rows={1} className="chat-pad-input chat-pad-value-input" placeholder={tr('chat.value')} />;
    };

    const panel = (
        <section
            className={`chat-pad-card${mobile ? ' chat-pad-sheet' : ''}`}
            data-testid="chat-pad-card"
            aria-label={tr('chat.chatPad')}
            style={mobile ? undefined : { maxHeight: '50%', right }}
        >
            <header className="chat-pad-header">
                <span className="chat-pad-title">{tr('chat.pad')}</span>
                <button type="button" className="chat-pad-icon-btn" data-testid="chat-pad-collapse" title={tr('common.collapse')} aria-label={tr('chat.collapsePad')} onClick={() => { if (mobile) setSheetOpen(false); else onModeChange('collapsed'); }}>─</button>
                <button type="button" className="chat-pad-icon-btn" data-testid="chat-pad-close" title={tr('common.close')} aria-label={tr('chat.closePad')} onClick={() => { cancelEdits(); setSheetOpen(false); onModeChange('hidden'); }}>✕</button>
            </header>
            <div className="chat-pad-body" data-testid="chat-pad-body">
                {pad.rows.map(row => {
                    const rowDraft = draft && draft.rowId === row.id ? draft : null;
                    const flashing = flashIds.includes(row.id);
                    return (
                        <div
                            key={row.id}
                            className={`chat-pad-row${flashing ? ' chat-pad-flash' : ''}`}
                            data-testid={`chat-pad-row-${row.id}`}
                            data-flash={flashing ? 'true' : undefined}
                            onBlur={rowDraft ? onRowBlur : undefined}
                        >
                            {rowDraft
                                ? renderEditor('key', rowDraft.key, false)
                                : <div className="chat-pad-key" data-testid="chat-pad-key">{row.key}</div>}
                            {rowDraft
                                ? renderEditor('value', rowDraft.value, true)
                                : <div className="chat-pad-value" data-testid="chat-pad-value">{row.value}</div>}
                            <div className="chat-pad-row-actions">
                                {!rowDraft && (
                                    <button type="button" className="chat-pad-icon-btn chat-pad-edit" data-testid="chat-pad-edit" title={tr('chat.editRow')} aria-label={tr('chat.editKey', { key: row.key })} onClick={() => startEdit(row.id)}>✎</button>
                                )}
                                <button type="button" className="chat-pad-icon-btn" data-testid="chat-pad-copy" title={tr('chat.copyValue')} aria-label={tr('chat.copyKey', { key: row.key })} onClick={() => copy(row.id, row.value)}>
                                    {copiedId === row.id ? tr('common.copied') : '⧉'}
                                </button>
                                <button type="button" className="chat-pad-icon-btn chat-pad-delete" data-testid="chat-pad-delete" title={tr('chat.deleteRow')} aria-label={tr('chat.deleteKey', { key: row.key })} onClick={() => deleteRow(row.id)}>🗑</button>
                            </div>
                        </div>
                    );
                })}
                {draft && (draft.rowId === null || !pad.rows.some(r => r.id === draft.rowId)) && (
                    <div className="chat-pad-row chat-pad-row-new" data-testid="chat-pad-row-new" onBlur={onRowBlur}>
                        {renderEditor('key', draft.key, true)}
                        {renderEditor('value', draft.value, false)}
                    </div>
                )}
                {noteDraft !== null ? (
                    <textarea
                        className="chat-pad-input chat-pad-note-input"
                        data-testid="chat-pad-note-input"
                        aria-label={tr('chat.padNote')}
                        autoFocus
                        rows={2}
                        maxLength={PAD_MAX_VALUE_LENGTH}
                        value={noteDraft}
                        onChange={e => setNoteDraft(e.target.value)}
                        onKeyDown={e => onEditorKeyDown(e, () => { void commitNote(); })}
                        onBlur={() => { void commitNote(); }}
                    />
                ) : pad.note ? (
                    <div className="chat-pad-note-row">
                        <div className="chat-pad-note" data-testid="chat-pad-note">{pad.note}</div>
                        <button type="button" className="chat-pad-icon-btn chat-pad-edit" data-testid="chat-pad-note-edit" title={tr('chat.editNote')} aria-label={tr('chat.editNote')} onClick={startNoteEdit}>✎</button>
                    </div>
                ) : (
                    <button
                        type="button"
                        className="chat-pad-note chat-pad-note-empty"
                        data-testid="chat-pad-note-add"
                        onClick={startNoteEdit}
                    >
                        {tr('chat.addANote')}
                    </button>
                )}
            </div>
            {notice && <div className="chat-pad-notice" role="status" data-testid="chat-pad-notice">{notice}</div>}
            <footer className="chat-pad-footer">
                <button
                    type="button"
                    className="chat-pad-add"
                    data-testid="chat-pad-add"
                    onClick={() => { cancelRef.current = false; setNotice(null); setDraft({ rowId: null, key: '', value: '' }); }}
                >
                    {tr('chat.add')}
                </button>
            </footer>
        </section>
    );

    if (!mobile) return panel;
    return (
        <>
            {pill(() => setSheetOpen(true))}
            <BottomSheet isOpen={sheetOpen} onClose={() => { setSheetOpen(false); }}>
                {panel}
            </BottomSheet>
        </>
    );
}
