import { NOTE_REFERENCE_MAX } from './useNoteReferences';
import type { NoteTextReference } from './useNoteReferences';
import { tr } from '../../../../i18n';

export interface NoteReferenceChipsProps {
    references: NoteTextReference[];
    onRemove: (id: string) => void;
    className?: string;
}

export function NoteReferenceChips({ references, onRemove, className }: NoteReferenceChipsProps) {
    if (references.length === 0) return null;

    return (
        <div
            className={`flex flex-col gap-1 ${className ?? ''}`}
            data-testid="note-reference-chips"
        >
            {references.map(ref => (
                <div
                    key={ref.id}
                    className="flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-line-strong dark:border-line-dark bg-[#f5f5f5] dark:bg-raised-dark text-xs text-ink dark:text-ink-dark"
                    data-testid="note-reference-chip"
                >
                    <span className="shrink-0">📎</span>
                    <span
                        className="shrink-0 font-medium text-[10px] uppercase tracking-wide text-ink-faint"
                        title={ref.notePath}
                    >
                        {ref.noteTitle}
                    </span>
                    <span className="flex-1 min-w-0 truncate text-ink dark:text-ink-dark">
                        {ref.preview}
                    </span>
                    {ref.truncated && (
                        <span
                            className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400"
                            title={tr('notes.selectionExceeded4000CharactersAndWas')}
                            data-testid="note-reference-chip-truncated"
                        >
                            {tr('notes.truncated')}
                        </span>
                    )}
                    <button
                        type="button"
                        onClick={() => onRemove(ref.id)}
                        title={tr('notes.removeReference')}
                        className="shrink-0 w-5 h-5 flex items-center justify-center rounded bg-transparent border-none text-ink-faint hover:text-danger-bright cursor-pointer text-sm"
                        data-testid="note-reference-chip-remove"
                    >
                        ×
                    </button>
                </div>
            ))}
            {references.length >= NOTE_REFERENCE_MAX && (
                <div
                    className="text-[10px] text-ink-faint px-1"
                    data-testid="note-reference-max-notice"
                >
                    {tr('notes.maxNoteReferenceMaxReferencesReached', { NOTE_REFERENCE_MAX })}
                </div>
            )}
        </div>
    );
}
