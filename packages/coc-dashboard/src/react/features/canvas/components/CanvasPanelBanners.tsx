/**
 * CanvasPanelBanners — the three stacked notices under the header: read-only history, a 409 save conflict, and a
 * pending remote AI update.
 *
 * The conflict banner wins over the remote-update banner: once a save is rejected, "load latest" is the only way
 * forward, so showing both would offer the same action twice.
 */

import { revisionOf, type CanvasDoc } from '../canvasRecords';
import type { SaveState } from '../canvas-panel-model';
import { tr } from '../../../../i18n';

export interface CanvasPanelBannersProps {
    canvas: CanvasDoc | null;
    viewingVersion: CanvasDoc | null;
    dirty: boolean;
    restoring: boolean;
    onRestore: () => void;
    onBackToLatest: () => void;
    saveState: SaveState;
    remoteUpdatePending: boolean;
    onLoadLatest: () => void;
}

export function CanvasPanelBanners({
    canvas, viewingVersion, dirty, restoring, onRestore, onBackToLatest,
    saveState, remoteUpdatePending, onLoadLatest,
}: CanvasPanelBannersProps) {
    return (
        <>
            {viewingVersion && canvas && (
                <div className="flex items-center gap-2 px-3 py-2 text-[11px] bg-violet-50 dark:bg-violet-950 border-b border-violet-200 dark:border-violet-800" data-testid="canvas-panel-history-banner">
                    <span className="flex-1">
                        {viewingVersion.document?.lastEditor === 'ai' ? tr('canvas.viewingRevViewingVersionOfCanvasAi', { viewingVersion: revisionOf(viewingVersion), canvas: revisionOf(canvas) }) : tr('canvas.viewingRevViewingVersionOfCanvasYou', { viewingVersion: revisionOf(viewingVersion), canvas: revisionOf(canvas) })}
                    </span>
                    <button
                        type="button"
                        className="underline font-semibold disabled:opacity-40"
                        disabled={dirty || restoring}
                        title={dirty ? tr('canvas.saveOrDiscardYourUnsavedEdits') : undefined}
                        onClick={onRestore}
                        data-testid="canvas-panel-restore"
                    >
                        {restoring ? tr('canvas.restoring') : tr('canvas.restoreAsLatest')}
                    </button>
                    <button type="button" className="underline" onClick={onBackToLatest} data-testid="canvas-panel-back-to-latest">
                        {tr('canvas.backToLatest')}
                    </button>
                </div>
            )}

            {saveState === 'conflict' && (
                <div className="px-3 py-2 text-[11px] bg-amber-50 dark:bg-amber-950 border-b border-amber-200 dark:border-amber-800" data-testid="canvas-panel-conflict-banner">
                    {tr('canvas.theCanvasChangedWhileYouWere')}{' '}
                    <button type="button" className="underline font-semibold" onClick={onLoadLatest}>
                        {tr('canvas.loadLatestDiscardsYourEdits')}
                    </button>
                </div>
            )}
            {remoteUpdatePending && saveState !== 'conflict' && (
                <div className="px-3 py-2 text-[11px] bg-sky-50 dark:bg-sky-950 border-b border-sky-200 dark:border-sky-800" data-testid="canvas-panel-remote-update-banner">
                    {tr('canvas.theAiUpdatedThisCanvas')}{' '}
                    <button type="button" className="underline font-semibold" onClick={onLoadLatest}>
                        {tr('canvas.loadLatestDiscardsYourEdits')}
                    </button>
                </div>
            )}
        </>
    );
}
