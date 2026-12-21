import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sandboxCloneBytes, sandboxCloneSlug, sandboxListClones, sandboxRepoKey } from '../src/sandbox-cache';

describe('native sandbox cache identity', () => {
    it('uses the normalized host and path as the shared repo key', () => {
        expect(sandboxRepoKey('GitHub.COM', ['Owner', 'Storage-XStore']))
            .toBe('github.com/owner/storage-xstore');
    });

    it('keeps clone slugs stable, safe, and bounded', () => {
        const key = 'github.com/owner/storage-xstore';
        expect(sandboxCloneSlug('Storage-XStore', key)).toBe('storage-xstore-103a3430.git');
        expect(sandboxCloneSlug('Böök / Repo', 'x')).toBe('b-k-repo-2d711642.git');
        expect(sandboxCloneSlug('***', 'x')).toBe('repo-2d711642.git');
        expect(sandboxCloneSlug('a'.repeat(45), 'x')).toBe(`${'a'.repeat(40)}-2d711642.git`);
    });

    it('finds and measures shared clones without counting other directories', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-cache-native-'));
        try {
            const clone = path.join(tmp, 'owner', 'app.git');
            fs.mkdirSync(path.join(clone, 'objects'), { recursive: true });
            fs.writeFileSync(path.join(clone, 'HEAD'), '1234');
            fs.writeFileSync(path.join(clone, 'objects', 'pack'), '123456');
            fs.mkdirSync(path.join(tmp, 'incomplete.git'));
            expect(await sandboxListClones(tmp)).toEqual([clone]);
            expect(await sandboxCloneBytes(clone)).toBe(10);
            expect(await sandboxListClones(path.join(tmp, 'missing'))).toEqual([]);
            expect(await sandboxListClones(path.join(clone, 'HEAD'))).toEqual([]);
            expect(await sandboxCloneBytes(path.join(clone, 'HEAD'))).toBe(0);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
