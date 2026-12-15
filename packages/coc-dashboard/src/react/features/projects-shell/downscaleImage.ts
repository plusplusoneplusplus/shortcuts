/** Width of a stored thumbnail: twice the widest tile, so it stays sharp on dense screens. */
const THUMB_WIDTH = 240;
/** Tiles show the top of an image, so a tall screenshot keeps only its first 4:3 of width. */
const MAX_ASPECT = 0.75;

/** A small copy (a data URL) of an image's top, so full-size pixels are not kept. */
export async function downscaleImage(blob: Blob): Promise<string> {
    const bitmap = await createImageBitmap(blob);
    try {
        const width = Math.min(THUMB_WIDTH, bitmap.width);
        const scale = width / bitmap.width;
        const sourceHeight = Math.min(bitmap.height, Math.round(bitmap.width * MAX_ASPECT));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = Math.max(1, Math.round(sourceHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('No canvas');
        context.drawImage(bitmap, 0, 0, bitmap.width, sourceHeight, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/webp', 0.82);
    } finally {
        bitmap.close();
    }
}
