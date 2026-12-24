/**
 * Image Store Tests (executors/image-store)
 *
 * Tests for the consolidated image-store module:
 * - Re-exports: saveImagesToTempFiles, cleanupTempDir, parseDataUrl, isImageDataUrl
 * - rehydrateImagesIfNeeded: the images a payload keeps in a blob file
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import { rehydrateImagesIfNeeded } from '../../src/server/executors/image-store';

/** A legacy `<dataDir>/blobs/<taskId>.images.json` file, as the former blob store wrote it. */
function writeImagesFile(taskId: string, images: string[], dataDir: string): string {
    const dir = path.join(dataDir, 'blobs');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${taskId}.images.json`);
    fs.writeFileSync(filePath, JSON.stringify(images), 'utf-8');
    return filePath;
}

// ============================================================================
// rehydrateImagesIfNeeded
// ============================================================================

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1}`;

describe('rehydrateImagesIfNeeded', () => {
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-image-store-test-'));
    });

    afterEach(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it('loads images from blob file when payload.images is empty', async () => {
        // Arrange: save an image to disk
        const filePath = writeImagesFile('task-x', [PNG_DATA_URL], tmpDir);
        const payload: any = { imagesFilePath: filePath, images: [] };

        // Act
        const loaded = await rehydrateImagesIfNeeded(payload);

        // Assert
        expect(loaded.images).toEqual([PNG_DATA_URL]);
    });

    it('loads images from blob file when payload.images is absent', async () => {
        const filePath = writeImagesFile('task-y', [PNG_DATA_URL], tmpDir);
        const payload: any = { imagesFilePath: filePath };

        const loaded = await rehydrateImagesIfNeeded(payload);

        expect(loaded.images).toEqual([PNG_DATA_URL]);
    });

    it('does not overwrite existing images', async () => {
        const filePath = writeImagesFile('task-z', [PNG_DATA_URL], tmpDir);
        const existing = ['data:image/png;base64,existing'];
        const payload: any = { imagesFilePath: filePath, images: existing };

        const loaded = await rehydrateImagesIfNeeded(payload);

        expect(loaded).toEqual({});
    });

    it('is a no-op when imagesFilePath is absent', async () => {
        const payload: any = { images: [] };

        const loaded = await rehydrateImagesIfNeeded(payload);

        expect(loaded).toEqual({});
    });

    it('is a no-op for null/undefined payload', async () => {
        await expect(rehydrateImagesIfNeeded(null)).resolves.toEqual({});
        await expect(rehydrateImagesIfNeeded(undefined)).resolves.toEqual({});
    });

    it('sets images to [] when blob file is missing', async () => {
        const payload: any = { imagesFilePath: path.join(tmpDir, 'nonexistent.json'), images: [] };

        const loaded = await rehydrateImagesIfNeeded(payload);

        expect(loaded.images).toEqual([]);
    });
});
