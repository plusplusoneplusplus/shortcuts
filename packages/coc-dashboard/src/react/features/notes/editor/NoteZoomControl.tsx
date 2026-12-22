import { useRef, useState } from 'react';
import { TOOLBAR_BUTTON_CLASS } from '@plusplusoneplusplus/tiptap-react/toolbar';
import {
    NOTE_ZOOM_DEFAULT,
    NOTE_ZOOM_PRESETS,
    type UseNoteZoomResult,
} from './useNoteZoom';
import { useDismiss } from '../../../hooks/ui/useDismiss';
import { tr } from '../../../../i18n';

export interface NoteZoomControlProps {
    /** Zoom state from `useNoteZoom`. */
    zoom: UseNoteZoomResult;
}

/**
 * Toolbar zoom control for the individual note page.
 *
 * The percentage is always shown (even at 100%).
 */
export function NoteZoomControl({ zoom }: NoteZoomControlProps) {
    const { zoom: level, setZoom, zoomIn, zoomOut, reset, canZoomIn, canZoomOut } = zoom;
    const [menuOpen, setMenuOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);

    useDismiss(menuOpen, [ref], () => setMenuOpen(false));

    const btnCls = TOOLBAR_BUTTON_CLASS + ' w-6';

    return (
        <div className="relative flex shrink-0 items-center" ref={ref} data-testid="note-zoom-control">
            <button
                type="button"
                title={tr('notes.zoomOut')}
                aria-label={tr('notes.zoomOut')}
                className={btnCls}
                disabled={!canZoomOut}
                onMouseDown={(e) => e.preventDefault()}
                onClick={zoomOut}
                data-testid="note-zoom-out"
            >
                −
            </button>
            <button
                type="button"
                title={tr('notes.zoomLevelClickToChooseA')}
                aria-label={tr('notes.zoomLevelClickToChooseA2', { level })}
                className={TOOLBAR_BUTTON_CLASS + ' min-w-[2.5rem] px-0.5 tabular-nums'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setMenuOpen((v) => !v)}
                data-testid="note-zoom-readout"
            >
                {level}%
            </button>
            <button
                type="button"
                title={tr('notes.zoomIn')}
                aria-label={tr('notes.zoomIn')}
                className={btnCls}
                disabled={!canZoomIn}
                onMouseDown={(e) => e.preventDefault()}
                onClick={zoomIn}
                data-testid="note-zoom-in"
            >
                +
            </button>

            {menuOpen && (
                <div
                    className="absolute top-full right-0 mt-1 z-50 py-1 rounded shadow-md border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] text-xs text-[#1e1e1e] dark:text-[#cccccc]"
                    data-testid="note-zoom-menu"
                    role="menu"
                >
                    {NOTE_ZOOM_PRESETS.map((preset) => (
                        <button
                            key={preset}
                            type="button"
                            role="menuitemradio"
                            aria-checked={level === preset}
                            className={
                                'block w-full text-left px-3 py-1 tabular-nums hover:bg-[#e0e0e0] dark:hover:bg-[#3c3c3c] ' +
                                (level === preset ? 'font-semibold bg-[#f0f0f0] dark:bg-[#2a2a2a]' : '')
                            }
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                                setZoom(preset);
                                setMenuOpen(false);
                            }}
                            data-testid={`note-zoom-preset-${preset}`}
                        >
                            {preset}%
                        </button>
                    ))}
                    <div className="my-1 border-t border-[#e0e0e0] dark:border-[#3c3c3c]" />
                    <button
                        type="button"
                        role="menuitem"
                        className="block w-full text-left px-3 py-1 hover:bg-[#e0e0e0] dark:hover:bg-[#3c3c3c]"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                            reset();
                            setMenuOpen(false);
                        }}
                        data-testid="note-zoom-reset"
                    >
                        {tr('notes.resetToNoteZoomDefault', { NOTE_ZOOM_DEFAULT })}
                    </button>
                </div>
            )}
        </div>
    );
}
