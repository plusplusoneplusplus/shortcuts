import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@plusplusoneplusplus/coc-core/platform', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-core/platform')>(),
    // The distro lookup is the async one: `listBrowseRoots` has to have the real
    // name to spell `\\wsl$\<distro>`, and the synchronous reader answers
    // `undefined` until something else has already resolved it.
    getDefaultWslDistroAsync: vi.fn(),
    getWslExecutablePath: vi.fn().mockReturnValue('C:\\Windows\\System32\\wsl.exe'),
    isWithinDirectory: vi.fn(),
    // WSL home lookup runs through the non-blocking execFileAsync.
    execFileAsync: vi.fn(),
}));
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>(),
    // Importing api-fs-routes transitively loads sse-handler, whose module-level
    // WarmStatusBridge singleton defaults its registry to `sdkServiceRegistry`
    // (the bridge only calls `.get()`, defensively).
    sdkServiceRegistry: { get: () => undefined },
}));
vi.mock('@plusplusoneplusplus/coc-git-providers', async (importOriginal) => ({
    // The work-items import graph (work-item-commands -> azure-boards provider)
    // and the PR query service pull these in at module load. The full mock must
    // stub them or the import graph throws on a missing export.
    ADO_RESOURCE_ID: '499b84ac-1321-427f-aa17-267ca6975798',
    resolveAdoAccessTokenValue: vi.fn(),
    PullRequestStatus: (await importOriginal<typeof import('@plusplusoneplusplus/coc-git-providers')>()).PullRequestStatus,
}));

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
import { listBrowseRoots } from '../../src/server/routes/api-fs-routes';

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
        vi.mocked(platform.getDefaultWslDistroAsync).mockResolvedValue('Ubuntu-24.04');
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
        vi.mocked(platform.getDefaultWslDistroAsync).mockResolvedValue('Ubuntu-24.04');
        vi.mocked(platform.execFileAsync).mockRejectedValue(new Error('home lookup failed'));

        const roots = await listBrowseRoots();

        expect(roots).toEqual([
            { label: 'WSL (Ubuntu-24.04)', path: String.raw`\\wsl$\Ubuntu-24.04` },
            { label: 'C:\\', path: 'C:\\' },
        ]);
    });
});
