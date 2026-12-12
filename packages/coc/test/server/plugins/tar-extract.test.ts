import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { extractGitHubTarball, normalizeRepoPath } from '../../../src/server/plugins/tar-extract';
import { makeTarball } from './fake-github';

describe('extractGitHubTarball', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-tar-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const read = (...p: string[]) => fs.readFileSync(path.join(dir, ...p), 'utf8');

    it('drops the GitHub folder prefix and writes files and folders', async () => {
        const result = await extractGitHubTarball(makeTarball({ 'README.md': 'hi', 'skills/a/SKILL.md': 'skill' }), dir);
        expect(result.files).toBe(2);
        expect(read('README.md')).toBe('hi');
        expect(read('skills', 'a', 'SKILL.md')).toBe('skill');
    });

    it('extracts only a subfolder, re-rooted', async () => {
        await extractGitHubTarball(makeTarball({ 'plugins/one/plugin.json': '{}', 'plugins/two/x': 'no', 'plugins/one-extra/y': 'no' }), dir, { subdir: './plugins/one/' });
        expect(fs.readdirSync(dir)).toEqual(['plugin.json']);
    });

    it('reads pax long names', async () => {
        const long = `${'deep/'.repeat(25)}file.txt`;
        await extractGitHubTarball(makeTarball({ [long]: 'long' }), dir);
        expect(read(...long.split('/'))).toBe('long');
    });

    it('skips entries and symlinks that would escape the folder', async () => {
        const result = await extractGitHubTarball(makeTarball({
            '../evil.txt': 'x',
            'ok.txt': 'ok',
            'out': { symlink: '../../outside' },
            'abs': { symlink: '/etc/passwd' },
        }), dir);
        expect(fs.existsSync(path.join(dir, '..', 'evil.txt'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'abs'))).toBe(false);
        expect(result.skipped).toEqual(expect.arrayContaining(['../evil.txt', 'out', 'abs']));
        expect(read('ok.txt')).toBe('ok');
    });

    it('keeps symlinks that stay inside the plugin', async () => {
        const result = await extractGitHubTarball(makeTarball({ 'shared/SKILL.md': 's', 'skills/link': { symlink: '../shared' } }), dir);
        if (result.skipped.includes('skills/link')) return; // no symlink rights (Windows)
        expect(read('skills', 'link', 'SKILL.md')).toBe('s');
    });

    it.skipIf(process.platform === 'win32')('keeps the executable bit', async () => {
        await extractGitHubTarball(makeTarball({ 'bin/tool': { content: '#!/bin/sh', mode: 0o755 }, 'plain': 'x' }), dir);
        expect(fs.statSync(path.join(dir, 'bin', 'tool')).mode & 0o111).not.toBe(0);
        expect(fs.statSync(path.join(dir, 'plain')).mode & 0o111).toBe(0);
    });
});

describe('normalizeRepoPath', () => {
    it('strips ./, slashes and backslashes', () => {
        expect(normalizeRepoPath('./plugins\\one/')).toBe('plugins/one');
        expect(normalizeRepoPath(undefined)).toBe('');
    });
});
