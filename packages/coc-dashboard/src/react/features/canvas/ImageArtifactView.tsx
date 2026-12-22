/** ImageArtifactView: a raster image artifact (base64 content), view-only. */

import { tr } from '../../../i18n';

export interface ImageArtifactViewProps {
    /** Base64 image bytes. */
    content: string;
    mimeType: string | undefined;
    title: string;
}

/** A data URL for an image artifact, or null when its MIME type is not a raster image. */
export function imageArtifactSrc(content: string, mimeType: string | undefined): string | null {
    if (!mimeType || !/^image\/(png|jpeg|gif|webp)$/.test(mimeType)) return null;
    return `data:${mimeType};base64,${content}`;
}

export function ImageArtifactView({ content, mimeType, title }: ImageArtifactViewProps) {
    const src = imageArtifactSrc(content, mimeType);
    return (
        <div className="flex h-full min-h-[200px] items-center justify-center overflow-auto bg-[#f5f5f5] p-3 dark:bg-[#1e1e1e]" data-testid="image-artifact-view">
            {src
                ? <img src={src} alt={title} className="max-h-full max-w-full object-contain" data-testid="image-artifact-img" />
                : <span className="text-xs text-red-500">{tr('canvas.unsupportedImageType')}</span>}
        </div>
    );
}
