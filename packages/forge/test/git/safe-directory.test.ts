/**
 * Resolving the `safe.directory` entry — the win32-only path arithmetic that
 * stays in TypeScript because Rust is decided never to learn about WSL.
 *
 * The ensure itself runs its two `git config --global` calls in the native
 * addon, so its tests live in `safe-directory-native.test.ts`, where they drive
 * a real `git config` against a temp global config file instead of asserting
 * which child process Node was asked to start. Since AC-08 deleted the sync
 * ensure, this module spawns nothing at all.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    clearGitSafeDirectoryCache,
    resolveGitSafeDirectory,
} from '../../src/git/safe-directory';
import { getDefaultWslDistroAsync } from '@plusplusoneplusplus/coc-agent-sdk/platform';

vi.mock('@plusplusoneplusplus/coc-agent-sdk/platform', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk/platform')>();
    return {
        ...actual,
        getDefaultWslDistroAsync: vi.fn(),
    };
});

const mockedGetDefaultWslDistro = vi.mocked(getDefaultWslDistroAsync);

describe('safe-directory', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearGitSafeDirectoryCache();
        mockedGetDefaultWslDistro.mockResolvedValue(undefined);
    });

    it('resolves Git for Windows safe.directory entries for WSL UNC paths', async () => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
            expect(await resolveGitSafeDirectory('\\\\wsl$\\Ubuntu-24.04\\home\\georgeqiao\\repo')).toBe(
                '%(prefix)///wsl$/Ubuntu-24.04/home/georgeqiao/repo',
            );
            expect(await resolveGitSafeDirectory('\\\\wsl.localhost\\Ubuntu\\home\\me\\repo\\')).toBe(
                '%(prefix)///wsl.localhost/Ubuntu/home/me/repo',
            );
        } finally {
            Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
        }
    });

    it('resolves Linux-style WSL paths using the default distro on Windows', async () => {
        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        mockedGetDefaultWslDistro.mockResolvedValue('Ubuntu-24.04');
        try {
            expect(await resolveGitSafeDirectory('/home/georgeqiao/repo')).toBe(
                '%(prefix)///wsl$/Ubuntu-24.04/home/georgeqiao/repo',
            );
        } finally {
            Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
        }
    });

    it('skips non-WSL paths and non-Windows hosts', async () => {
        expect(await resolveGitSafeDirectory('C:\\src\\repo')).toBeUndefined();

        const originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        try {
            expect(await resolveGitSafeDirectory('\\\\wsl$\\Ubuntu\\home\\me\\repo')).toBeUndefined();
        } finally {
            Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
        }
    });
});
