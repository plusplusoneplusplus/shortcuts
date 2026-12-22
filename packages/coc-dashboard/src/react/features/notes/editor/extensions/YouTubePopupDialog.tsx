/**
 * YouTubePopupDialog — the ⛶ Popup player for YouTube note links.
 *
 * Rendering is fully gated on `videoId`: when it is `null` the component returns `null`, so closing the dialog
 * unmounts the iframe and playback stops.
 */

import { Dialog } from '../../../../ui/Dialog';
import { YouTubePopupPlayer } from '@plusplusoneplusplus/tiptap-embeds/youtube';
import { tr } from '../../../../../i18n';

export interface YouTubePopupDialogProps {
    /** The video id to play, or `null` to keep the dialog closed / unmounted. */
    videoId: string | null;
    /** Called when the reader dismisses the dialog (backdrop / ✕ / Esc). */
    onClose: () => void;
}

export function YouTubePopupDialog({ videoId, onClose }: YouTubePopupDialogProps) {
    // Gate on the id so a close (id → null) unmounts the iframe → playback stops.
    if (!videoId) return null;

    return (
        <Dialog open onClose={onClose} title={tr('notes.youTube')} className="max-w-[800px]">
            <YouTubePopupPlayer videoId={videoId} />
        </Dialog>
    );
}
