/**
 * Upload files a project thread's prompt names by local path are carried to
 * the remote sandbox as attachments, since the remote can't read this server's temp dir.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { attachmentTempRoots, findLocalAttachmentPaths, forwardLocalAttachments } from '../../../src/server/sandboxes/forward-attachments';
import { MAX_ATTACHMENT_SIZE } from '../../../src/server/core/attachment-utils';

describe('forward-attachments', () => {
    let tmp: string;
    let upload: string;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fwd-attach-'));
        upload = path.join(tmp, 'coc-attach-AbC123');
        fs.mkdirSync(upload);
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it('finds upload paths under the temp dir, without trailing punctuation or duplicates', () => {
        const image = path.join(upload, 'image.jpg');
        const notes = path.join(upload, 'notes.md');
        const content = `Reference screenshot at ${image}, if accessible. See ${notes}. Again: ${image}.`;
        expect(findLocalAttachmentPaths(content, [tmp])).toEqual([image, notes]);
    });

    it('ignores paths outside a coc-attach folder or nested deeper', () => {
        const content = [
            path.join(tmp, 'secret.txt'),
            path.join(tmp, 'other-dir', 'image.png'),
            path.join(upload, 'nested', 'image.png'),
            '/etc/passwd',
        ].join(' ');
        expect(findLocalAttachmentPaths(content, [tmp])).toEqual([]);
    });

    it('includes the resolved temp dir as a root', () => {
        const roots = attachmentTempRoots(tmp);
        expect(roots[0]).toBe(tmp);
        expect(roots).toContain(fs.realpathSync(tmp));
    });

    it('reads each file into a wire attachment and names it in the prompt instead of its path', () => {
        const image = path.join(upload, 'image.png');
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        fs.writeFileSync(image, bytes);
        const notes = path.join(upload, 'notes.md');
        fs.writeFileSync(notes, '# hi\n');

        const result = forwardLocalAttachments(`Look at ${image} and ${notes}.`, [image, notes]);
        expect(result.content).toBe('Look at image.png (attached to this message) and notes.md (attached to this message).');
        expect(result.attachments).toEqual([
            { name: 'image.png', mimeType: 'image/png', size: bytes.length, dataUrl: `data:image/png;base64,${bytes.toString('base64')}` },
            { name: 'notes.md', mimeType: 'text/plain', size: 5, dataUrl: `data:text/plain;base64,${Buffer.from('# hi\n').toString('base64')}` },
        ]);
    });

    it('skips missing and oversized files and leaves their paths as written', () => {
        const gone = path.join(upload, 'gone.png');
        const big = path.join(upload, 'big.png');
        fs.writeFileSync(big, Buffer.alloc(MAX_ATTACHMENT_SIZE + 1));
        const content = `See ${gone} and ${big}`;
        expect(forwardLocalAttachments(content, [gone, big])).toEqual({ content, attachments: [] });
    });
});
