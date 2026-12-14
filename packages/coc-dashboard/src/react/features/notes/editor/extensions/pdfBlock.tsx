/**
 * The Notes PDF block: the embeds package's `pdfBlock` node with the CoC hooks
 * filled in — the Notes-route URL rules, the pdf.js viewer, the Quick Ask /
 * region-ask overlays.
 */
import {
    PdfJsRenderer,
    createPdfBlock,
    type PdfBlockOptions as BasePdfBlockOptions,
} from '@plusplusoneplusplus/tiptap-embeds/pdf';
import { classifyPdfBlockUrl } from './pdfBlockUrl';
import { PDF_WORKER_URL } from './pdfWorker';
import { PdfQuickAskLayer } from './PdfQuickAskLayer';
import { PdfRegionAskLayer } from './PdfRegionAskLayer';
import { isDesktopShell } from '../../../../hooks/ui/useDesktopShell';

export type { PdfFullWindowRequest } from '@plusplusoneplusplus/tiptap-embeds/pdf';

export interface PdfBlockOptions extends BasePdfBlockOptions {
    /**
     * Goal 1: workspace the Quick Ask answer endpoint runs against. Threaded from
     * NoteEditor so a text-layer selection can be asked→answered. Undefined
     * disables the Quick Ask layer (e.g. non-note reuse of RichEditorCore).
     */
    workspaceId?: string;
}

export const PdfBlock = createPdfBlock<PdfBlockOptions>({
    classifyUrl: (url) => classifyPdfBlockUrl(url, window.location.origin),
    isDesktopShell: () => isDesktopShell(),
    renderViewer: ({ href, label, height, onError }) => (
        <PdfJsRenderer url={href} workerSrc={PDF_WORKER_URL} label={label} height={height} onError={onError} />
    ),
    renderOverlay: ({ url, containerRef, options }) => {
        return (
            <>
                {/* Goal 1: Quick Ask over the pdf.js text layer. */}
                <PdfQuickAskLayer containerRef={containerRef} workspaceId={options.workspaceId} pdfUrl={url} />
                {/* Goal 4 AC-01: drag-a-box vision ask over a figure. */}
                <PdfRegionAskLayer containerRef={containerRef} workspaceId={options.workspaceId} />
            </>
        );
    },
});
