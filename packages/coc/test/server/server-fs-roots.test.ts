import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@plusplusoneplusplus/coc-core/platform', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-core/platform')>(),
    execFileAsync: vi.fn()
}));
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>(),
    // Importing server-fs transitively loads sse-handler, whose module-level
    // WarmStatusBridge singleton defaults its registry to `sdkServiceRegistry`
    // (the bridge only calls `.get()`, defensively).
    sdkServiceRegistry: { get: () => undefined },
}));
vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return {
        ...actual,
        ADO_RESOURCE_ID: '499b84ac-1321-427f-aa17-267ca6975798',
        resolveAdoAccessTokenValue: vi.fn(),
        PullRequestStatus: (await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>()).PullRequestStatus,
        getDefaultWslDistroAsync: vi.fn(),
        getWslExecutablePath: vi.fn().mockReturnValue('C:\\Windows\\System32\\wsl.exe'),
        isWithinDirectory: vi.fn()
    };
});

vi.mock('fs', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs');
    return {
        ...actual,
        promises: {
            ...actual.promises,
            access: vi.fn(),
        },
    };
});

import * as fs from 'fs';
import * as platform from '@plusplusoneplusplus/coc-core/platform';
import { getDefaultWslDistroAsync } from '@plusplusoneplusplus/coc-native';
import { listBrowseRoots } from '../../src/server/workspaces/server-fs';

/** Make fs.promises.access resolve for the given paths and reject for everything else. */
function mockExistingPaths(existing: string[]): void {
    vi.mocked(fs.promises.access).mockImplementation((async (pathLike: fs.PathLike) => {
        if (existing.includes(String(pathLike))) {
            return undefined;
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }) as typeof fs.promises.access);
}

describe('listBrowseRoots', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.runIf(process.platform === 'win32')('returns WSL home plus available drive roots on Windows', async () => {
        mockExistingPaths(['C:\\', 'Q:\\', 'S:\\']);
        vi.mocked(getDefaultWslDistroAsync).mockResolvedValue('Ubuntu-24.04');
        vi.mocked(platform.execFileAsync).mockResolvedValue({ stdout: '/home/georgeqiao\n', stderr: '' });

        const roots = await listBrowseRoots();

        expect(roots).toEqual([
            { label: 'WSL Home (Ubuntu-24.04)', path: String.raw`\\wsl$\Ubuntu-24.04\home\georgeqiao` },
            { label: 'C:\\', path: 'C:\\' },
            { label: 'Q:\\', path: 'Q:\\' },
            { label: 'S:\\', path: 'S:\\' },
        ]);
    });

    it.runIf(process.platform === 'win32')('keeps a WSL distro root even when home lookup fails', async () => {
        mockExistingPaths(['C:\\']);
        vi.mocked(getDefaultWslDistroAsync).mockResolvedValue('Ubuntu-24.04');
        vi.mocked(platform.execFileAsync).mockRejectedValue(new Error('home lookup failed'));

        const roots = await listBrowseRoots();

        expect(roots).toEqual([
            { label: 'WSL (Ubuntu-24.04)', path: String.raw`\\wsl$\Ubuntu-24.04` },
            { label: 'C:\\', path: 'C:\\' },
        ]);
    });
});
