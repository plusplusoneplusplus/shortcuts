/**
 * File identity on the owning filesystem, run natively
 * (`rust/core/src/language_servers/file_identity.rs`). Case-insensitive
 * aliases, case-sensitive directories and Windows roots are pinned over a
 * fake filesystem by `rust/core/tests/fixtures/language_server_sessions`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveFileIdentity } from '../src/language-server-sessions';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function directory() { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-identity-')); roots.push(root); return root; }

describe('owning filesystem file identity', () => {
    it('preserves spelling, encoded characters and distinct case-sensitive names', () => {
        const root = directory();
        fs.writeFileSync(path.join(root, 'Mixed #%.ts'), 'one');
        expect(resolveFileIdentity(root, 'Mixed #%.ts')).toBe('Mixed #%.ts');
        // The actual filesystem may be case-insensitive on Windows/macOS.
        if (!fs.existsSync(path.join(root, 'mixed #%.ts'))) {
            fs.writeFileSync(path.join(root, 'mixed #%.ts'), 'two');
            expect(resolveFileIdentity(root, 'mixed #%.ts')).toBe('mixed #%.ts');
        }
    });

    it.each(['../secret', 'sub/../../secret', '/secret', '\\secret', 'C:\\secret', '\\\\server\\share\\secret', 'a/../b', ''])('rejects unsafe path %s', relative => {
        expect(() => resolveFileIdentity(directory(), relative)).toThrow('Invalid workspace file path.');
    });

    it('rejects unavailable files and directories', () => {
        const root = directory();
        fs.mkdirSync(path.join(root, 'folder'));
        expect(() => resolveFileIdentity(root, 'missing')).toThrow();
        expect(() => resolveFileIdentity(root, 'folder')).toThrow('regular file');
    });

    it('does not merge hard link names or symlink spellings', () => {
        const root = directory();
        fs.writeFileSync(path.join(root, 'one'), 'text');
        fs.linkSync(path.join(root, 'one'), path.join(root, 'two'));
        expect(resolveFileIdentity(root, 'one')).toBe('one');
        expect(resolveFileIdentity(root, 'two')).toBe('two');
        if (process.platform !== 'win32') {
            fs.symlinkSync('one', path.join(root, 'link'));
            expect(resolveFileIdentity(root, 'link')).toBe('link');
            fs.symlinkSync(directory(), path.join(root, 'outside'));
            expect(() => resolveFileIdentity(root, 'outside/file')).toThrow();
        }
    });
});

