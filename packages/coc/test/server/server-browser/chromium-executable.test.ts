import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findChromium } from '../../../src/server/server-browser/chromium-executable';

describe('findChromium', () => {
    let home: string;
    const executable = (...parts: string[]) => {
        const file = path.join(home, ...parts);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '', { mode: 0o755 });
        return file;
    };
    beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-find-chromium-')); });
    afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

    it('prefers an installed browser on PATH, then the newest Playwright build', () => {
        const env = { PATH: path.join(home, 'bin') };
        executable('.cache', 'ms-playwright', 'chromium-998', 'chrome-linux', 'chrome');
        const newest = executable('.cache', 'ms-playwright', 'chromium-1200', 'chrome-linux64', 'chrome');
        executable('.cache', 'ms-playwright', 'chromium_headless_shell-1300', 'chrome-linux', 'chrome');
        expect(findChromium('linux', env, home)).toBe(newest);
        const installed = executable('bin', 'chromium');
        expect(findChromium('linux', env, home)).toBe(installed);
    });

    it('finds Edge on Windows', () => {
        const edge = executable('Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
        expect(findChromium('win32', { PROGRAMFILES: path.join(home, 'Program Files') }, home)).toBe(edge);
    });

    it('uses only the override when one is set, and explains how to install a browser', () => {
        const custom = executable('custom');
        expect(findChromium('linux', { COC_BROWSER_PATH: custom }, home)).toBe(custom);
        expect(() => findChromium('linux', { COC_BROWSER_PATH: path.join(home, 'nope'), PATH: '' }, home)).toThrow('COC_BROWSER_PATH does not point');
        expect(() => findChromium('linux', { PATH: '' }, home)).toThrow('npx playwright install --with-deps chromium');
    });
});
