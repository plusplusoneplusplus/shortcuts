import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const git = vi.hoisted(() => vi.fn());
vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    execGitAsync: git,
}));

import { RepoTreeService } from '../../src/server/repos/tree-service';

let tmp: string;
let roots: string[];

beforeEach(() => {
    git.mockReset();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-content-adapter-'));
    roots = [path.join(tmp, 'one'), path.join(tmp, 'two')];
    for (const dir of roots) {fs.mkdirSync(dir);}
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('repository metadata workspace adapter', () => {
    it('reads metadata through the native git summary for each workspace root', async () => {
        // Head sha and origin come from Rust (`repoInfoFromWorkspace`), which
        // routes WSL roots itself; the TypeScript git runner is not used.
        for (const [i, rootPath] of roots.entries()) {
            const info = await RepoTreeService.toRepoInfo({ id: `repo-${i}`, name: `Repo ${i}`, rootPath });
            expect(info).toMatchObject({ id: `repo-${i}`, name: `Repo ${i}`, localPath: rootPath, headSha: '' });
        }
        expect(git).not.toHaveBeenCalled();
    });

    it('keeps workspace metadata when the root is not a git repo', async () => {
        const workspace = { id: 'repo-0', name: 'Repo', rootPath: roots[0] };
        const info = await RepoTreeService.toRepoInfo(workspace);
        expect(info.headSha).toBe('');
        expect(info).not.toHaveProperty('remoteUrl');
        expect(await RepoTreeService.toRepoInfo({ ...workspace, remoteUrl: 'https://example.com/workspace.git' }))
            .toMatchObject({ headSha: '', remoteUrl: 'https://example.com/workspace.git' });
    });
});
