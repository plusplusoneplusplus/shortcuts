/**
 * SuggestionChips — renders server-provided follow-up suggestions as one compact row.
 *
 * Default: single click populates the input field.
 */
import { cn } from './cn';
import { tr } from '../../i18n';

export interface SuggestionChipsProps {
    suggestions: string[];
    onSelect: (text: string, event: React.MouseEvent<HTMLButtonElement>) => void;
    disabled?: boolean;
    /** Pass true when the Ctrl/Meta modifier is held to show the "send" visual state. */
    ctrlHeld?: boolean;
    /** When set, renders an inline dismiss button at the end of the row. */
    onDismiss?: () => void;
}

const fadeInStyle: React.CSSProperties = {
    animation: 'suggestionFadeIn 0.2s ease-out forwards',
};

const keyframesStyle = `@keyframes suggestionFadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }`;

export function SuggestionChips({ suggestions, onSelect, disabled, ctrlHeld, onDismiss }: SuggestionChipsProps) {
    if (suggestions.length === 0) return null;

    const hint = ctrlHeld ? tr('ui.clickToSend') : tr('ui.clickToEditCtrlClickTo');

    return (
        <>
            <style>{keyframesStyle}</style>
            <div className="flex items-center gap-1.5 w-full min-w-0" style={fadeInStyle}>
                <div
                    className={cn(
                        'flex flex-nowrap items-center gap-1.5 flex-1 min-w-0 overflow-x-auto',
                        disabled && 'pointer-events-none opacity-50',
                    )}
                    data-testid="suggestion-chips"
                >
                    {suggestions.map((text, i) => (
                        <button
                            key={i}
                            type="button"
                            className={cn(
                                'shrink-0 max-w-[16rem] truncate rounded-full border bg-transparent px-2.5 py-0.5 text-xs text-left cursor-pointer transition-colors',
                                ctrlHeld
                                    ? 'border-accent hover:bg-[#f2f1fd] text-accent dark:border-[#6a5ce0] dark:hover:bg-[#002d4e] dark:text-[#4fc3f7]'
                                    : 'border-line hover:bg-panel text-ink dark:border-line-dark dark:hover:bg-hover-dark dark:text-ink-dark',
                            )}
                            disabled={disabled}
                            onClick={(e) => onSelect(text, e)}
                            title={`${text}\n${hint}`}
                            data-testid="suggestion-chip"
                        >
                            <span className="mr-1">{ctrlHeld ? '↵' : '→'}</span>
                            {text}
                        </button>
                    ))}
                </div>
                {onDismiss && (
                    <button
                        type="button"
                        className="shrink-0 h-5 w-5 flex items-center justify-center rounded-full text-ink-faint hover:text-ink dark:hover:text-ink-dark hover:bg-line dark:hover:bg-line-dark text-[10px] leading-none cursor-pointer focus:outline-none focus:ring-1 focus:ring-accent/50"
                        onClick={onDismiss}
                        aria-label={tr('ui.dismissSuggestions')}
                        title={tr('ui.dismissSuggestions')}
                        data-testid="dismiss-suggestions-btn"
                    >
                        ✕
                    </button>
                )}
            </div>
        </>
    );
}
