import { useState, useCallback } from 'react';
import { cn } from './cn';
import { ImageLightbox } from './ImageLightbox';
import { tr } from '../../i18n';

export interface ImageGalleryProps {
    /** Base64 data-URL strings to render as thumbnails */
    images: string[];
    /** Optional additional className on the outer container */
    className?: string;
    /** When true, render skeleton placeholders instead of images */
    loading?: boolean;
    /** Expected number of images (used for skeleton count when loading) */
    imagesCount?: number;
}

/** Read-only gallery of image thumbnails with click-to-expand lightbox. */
export function ImageGallery({ images, className, loading, imagesCount }: ImageGalleryProps) {
    const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

    const closeLightbox = useCallback(() => setLightboxIndex(null), []);

    if (loading) {
        const count = imagesCount && imagesCount > 0 ? imagesCount : 1;
        return (
            <div className={cn('flex flex-wrap gap-2 mt-2', className)} data-testid="image-gallery-loading">
                {Array.from({ length: count }, (_, i) => (
                    <div
                        key={i}
                        className="w-16 h-16 rounded overflow-hidden border border-line-strong dark:border-line-dark bg-line dark:bg-line-dark animate-pulse"
                        data-testid="image-gallery-skeleton"
                    />
                ))}
            </div>
        );
    }

    if (!images || images.length === 0) return null;

    return (
        <>
            <div className={cn('flex flex-wrap gap-2 mt-2', className)} data-testid="image-gallery">
                {images.map((dataUrl, index) => (
                    <div
                        key={index}
                        className="w-16 h-16 rounded overflow-hidden border border-line-strong dark:border-line-dark bg-[#f5f5f5] dark:bg-raised-dark cursor-pointer"
                        data-testid="image-gallery-item"
                        onClick={() => setLightboxIndex(index)}
                    >
                        <img
                            src={dataUrl}
                            alt={tr('ui.attachedImageIndex', { index: index + 1 })}
                            className="w-full h-full object-cover"
                        />
                    </div>
                ))}
            </div>
            <ImageLightbox
                src={lightboxIndex !== null ? images[lightboxIndex] : null}
                alt={lightboxIndex !== null ? tr('ui.attachedImageLightboxIndex', { lightboxIndex: lightboxIndex + 1 }) : undefined}
                onClose={closeLightbox}
            />
        </>
    );
}
