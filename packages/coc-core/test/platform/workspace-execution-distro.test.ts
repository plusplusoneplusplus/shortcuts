/**
 * The default-distro lookup now lives in Rust (`coc-base`'s `workspace`
 * module); its caching, de-duplication and retry rules are tested there
 * (`rust/base/tests/distro.rs`, with an injected `wsl.exe`). What is left to pin
 * here is the wrapper: that it hands `process.platform` and `SystemRoot` to the
 * native side, so the win32-only behaviour is covered on Linux and macOS CI too.
 *
 * No test here can fake `wsl.exe`, so each one stays on a path where the real
 * answer is decided before any spawn: not win32, or no `SystemRoot`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    clearWorkspaceExecutionCaches,
    getDefaultWslDistro,
    getDefaultWslDistroAsync,
    normalizeExecutionPath,
    normalizeExecutionPathAsync,
    resolveWorkspaceExecutionContextAsync,
    translatePathForHostFilesystemAsync,
    warmWslDistroCache,
} from '../../src/platform/workspace-execution';

const originalPlatform = process.platform;
const originalSystemRoot = process.env['SystemRoot'];

function setPlatform(value: string): void {
    Object.defineProperty(process, 'platform', { value, configurable: true });
}

beforeEach(() => {
    clearWorkspaceExecutionCaches();
    delete process.env['SystemRoot'];
});

afterEach(() => {
    setPlatform(originalPlatform);
    clearWorkspaceExecutionCaches();
    if (originalSystemRoot === undefined) {
        delete process.env['SystemRoot'];
    } else {
        process.env['SystemRoot'] = originalSystemRoot;
    }
});

describe('default WSL distro lookup', () => {
    it('answers nothing on a non-Windows host', async () => {
        setPlatform('linux');
        await expect(getDefaultWslDistroAsync()).resolves.toBeUndefined();
        expect(getDefaultWslDistro()).toBeUndefined();
    });

    it('treats a missing SystemRoot as a definitive absence', async () => {
        setPlatform('win32');
        await expect(getDefaultWslDistroAsync()).resolves.toBeUndefined();
        await expect(getDefaultWslDistroAsync()).resolves.toBeUndefined();
        await expect(warmWslDistroCache()).resolves.toBeUndefined();
    });

    it('leaves the synchronous reader as a pure cache read', () => {
        setPlatform('win32');
        expect(getDefaultWslDistro()).toBeUndefined();
    });
});

describe('async path resolution', () => {
    it('takes the distro from a UNC path without looking one up', async () => {
        setPlatform('win32');
        const context = await resolveWorkspaceExecutionContextAsync('\\\\wsl$\\Debian\\home\\me\\repo');

        expect(context).toMatchObject({ kind: 'wsl', distro: 'Debian', linuxWorkingDirectory: '/home/me/repo' });
    });

    it('leaves a bare Linux path on win32 without a distro when WSL is absent', async () => {
        setPlatform('win32');
        const context = await resolveWorkspaceExecutionContextAsync('/home/me/repo');

        expect(context).toMatchObject({ kind: 'wsl', linuxWorkingDirectory: '/home/me/repo' });
        expect((context as { distro?: string }).distro).toBeUndefined();
    });

    it('does not look anything up off win32', async () => {
        setPlatform('linux');
        const context = await resolveWorkspaceExecutionContextAsync('/home/me/repo');

        expect(context.kind).toBe('windows');
        await expect(normalizeExecutionPathAsync('/home/me/repo')).resolves.toBe('/home/me/repo');
    });

    it('translates a UNC path without a lookup', async () => {
        setPlatform('win32');
        await expect(translatePathForHostFilesystemAsync('\\\\wsl.localhost\\Debian\\home\\me\\repo')).resolves
            .toBe('\\\\wsl$\\Debian\\home\\me\\repo');
    });

    it('throws only when the distro is genuinely absent', async () => {
        setPlatform('win32');

        await expect(translatePathForHostFilesystemAsync('/home/me/repo')).rejects
            .toThrow('without a WSL distro');
    });

    it('keys a bare Linux path under the placeholder distro until one resolves', async () => {
        setPlatform('win32');

        expect(normalizeExecutionPath('/home/me/repo')).toBe('wsl://default/home/me/repo');
        await expect(normalizeExecutionPathAsync('/home/me/repo')).resolves.toBe('wsl://default/home/me/repo');
    });
});
