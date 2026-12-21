/**
 * N-API boundary for image files (`rust/core/src/image_file.rs`): the
 * evaluation object is reshaped into the old TypeScript shapes (absent keys
 * stay absent), and bytes cross as Buffers.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    evaluateClaudeImageFile,
    MAX_CLAUDE_IMAGE_BYTES,
    sniffClaudeImageMediaType,
    sniffUnsupportedImageFormat,
    tryConvertImageFileToDataUrl,
    tryReadImageAsBase64,
} from '../src/image-file';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe('image file capability', () => {
    let tmp: string;
    beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'image-boundary-')); });
    afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    const write = (name: string, bytes: Buffer | string) => {
        const file = path.join(tmp, name);
        fs.writeFileSync(file, bytes);
        return file;
    };

    it('forwards an image whose name lost its extension', () => {
        const file = write('upload', PNG);
        expect(evaluateClaudeImageFile(file)).toStrictEqual({
            ok: true,
            source: { media_type: 'image/png', data: PNG.toString('base64') },
            byteSize: PNG.length,
            extension: '',
            mediaType: 'image/png',
        });
        expect(tryReadImageAsBase64(file)).toStrictEqual({ media_type: 'image/png', data: PNG.toString('base64') });
        expect(tryConvertImageFileToDataUrl(file)).toBeNull();
        expect(tryConvertImageFileToDataUrl(write('a.PNG', PNG))).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
    });

    it('reports skips with only the keys the TypeScript set', () => {
        expect(evaluateClaudeImageFile(write('p.bmp', 'BMxxxx'))).toStrictEqual({
            ok: false,
            skip: { reason: 'unsupported-format', limit: MAX_CLAUDE_IMAGE_BYTES, extension: 'bmp', detectedFormat: 'bmp' },
        });
        expect(evaluateClaudeImageFile(path.join(tmp, 'missing.jpg'))).toStrictEqual({
            ok: false,
            skip: { reason: 'read-error', limit: MAX_CLAUDE_IMAGE_BYTES, extension: 'jpg', mediaType: 'image/jpeg' },
        });
        expect(evaluateClaudeImageFile(write('notes.txt', 'hello'))).toBeNull();
    });

    it('sniffs bytes from Buffers', () => {
        expect(sniffClaudeImageMediaType(PNG)).toBe('image/png');
        expect(sniffClaudeImageMediaType(Buffer.from('nope'))).toBeNull();
        expect(sniffUnsupportedImageFormat(Buffer.from('II*\0'))).toBe('tiff');
        expect(sniffUnsupportedImageFormat(Buffer.alloc(0))).toBeNull();
    });
});
