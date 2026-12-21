import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadNativeCopilotTrust } from '../src';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Copilot trusted folders capability', () => {
    const native = loadNativeCopilotTrust();

    it('strips comment lines like the old regex', () => {
        const legacy = (text: string) => text.replace(/^\s*\/\/[^\n]*/gm, '');
        for (const text of ['// a\n{"u":"https://x//y"}\n', '{\n\n   // c\n}', '', '  // only']) {
            expect(native.stripJsoncComments(text)).toBe(legacy(text));
        }
    });

    it('adds a folder once and keeps the rest of the file', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-trust-'));
        dirs.push(dir);
        const config = path.join(dir, '.copilot', 'config.json');
        fs.mkdirSync(path.dirname(config));
        fs.writeFileSync(config, '// CLI\n{"auth":{"t":1},"trusted_folders":["/a"]}');
        const folder = path.join(dir, 'repo');
        expect(native.isCopilotFolderTrusted(config, folder)).toBe(false);
        expect(native.ensureCopilotFolderTrusted(config, `${folder}${path.sep}`)).toEqual({ folder, added: true });
        expect(native.ensureCopilotFolderTrusted(config, folder)).toEqual({ folder, added: false });
        expect(native.isCopilotFolderTrusted(config, folder)).toBe(true);
        expect(fs.readFileSync(config, 'utf-8')).toBe(`${JSON.stringify({ auth: { t: 1 }, trusted_folders: ['/a', folder] }, null, 2)}\n`);
        expect(native.normalizeCopilotTrustedFolder(`${folder}${path.sep}`)).toBe(folder);
    });

    it('throws when the file cannot be written', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-trust-'));
        dirs.push(dir);
        const blocker = path.join(dir, 'file');
        fs.writeFileSync(blocker, 'x');
        expect(() => native.ensureCopilotFolderTrusted(path.join(blocker, 'config.json'), dir)).toThrow(/Cannot update/);
    });
});
