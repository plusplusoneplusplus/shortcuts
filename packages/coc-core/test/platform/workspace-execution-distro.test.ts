/**
 * The default-distro lookup now lives in Rust (`coc-base`'s `workspace`
 * module); its caching, de-duplication and retry rules are tested there
 * (`rust/base/tests/distro.rs`, with an injected `wsl.exe`). What is left to pin
 * here is the native boundary: Rust reads the real host and SystemRoot itself.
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
} from '@plusplusoneplusplus/coc-native';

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
        await expect(getDefaultWslDistroAsync()).resolves.toBeNull();
        expect(getDefaultWslDistro()).toBeNull();
    });

    it('treats a missing SystemRoot as a definitive absence', async () => {
        await expect(getDefaultWslDistroAsync()).resolves.toBeNull();
        await expect(getDefaultWslDistroAsync()).resolves.toBeNull();
        await expect(warmWslDistroCache()).resolves.toBeUndefined();
    });

    it('leaves the synchronous reader as a pure cache read', () => {
        expect(getDefaultWslDistro()).toBeNull();
    });
});

describe('async path resolution', () => {
    it('takes the distro from a UNC path without looking one up', async () => {
        const context = await resolveWorkspaceExecutionContextAsync('\\\\wsl$\\Debian\\home\\me\\repo');

        expect(context).toMatchObject({ kind: 'wsl', distro: 'Debian', linuxWorkingDirectory: '/home/me/repo' });
    });

    it.runIf(process.platform === 'win32')('leaves a bare Linux path on win32 without a distro when WSL is absent', async () => {
        const context = await resolveWorkspaceExecutionContextAsync('/home/me/repo');

        expect(context).toMatchObject({ kind: 'wsl', linuxWorkingDirectory: '/home/me/repo' });
        expect(context.kind === 'wsl' ? context.distro ?? null : null).toBeNull();
    });

    it.runIf(process.platform !== 'win32')('does not look anything up off win32 even if Node is spoofed', async () => {
        setPlatform('win32');
        const context = await resolveWorkspaceExecutionContextAsync('/home/me/repo');

        expect(context.kind).toBe('windows');
        await expect(normalizeExecutionPathAsync('/home/me/repo')).resolves.toBe('/home/me/repo');
    });

    it.runIf(process.platform === 'win32')('translates a UNC path without a lookup', async () => {
        await expect(translatePathForHostFilesystemAsync('\\\\wsl.localhost\\Debian\\home\\me\\repo')).resolves
            .toBe('\\\\wsl$\\Debian\\home\\me\\repo');
    });

    it.runIf(process.platform === 'win32')('throws only when the distro is genuinely absent', async () => {

        await expect(translatePathForHostFilesystemAsync('/home/me/repo')).rejects
            .toThrow('without a WSL distro');
    });

    it.runIf(process.platform === 'win32')('keys a bare Linux path under the placeholder distro until one resolves', async () => {

        expect(normalizeExecutionPath('/home/me/repo')).toBe('wsl://default/home/me/repo');
        await expect(normalizeExecutionPathAsync('/home/me/repo')).resolves.toBe('wsl://default/home/me/repo');
    });
});
