/**
 * Tests for resolveSourceCanvasTarget — pure path + workspace resolution for
 * the docked source canvas (AC-06). Covers explicit wsId hints, longest-prefix
 * rootPath matching, first-workspace fallback, relative-path resolution against
 * the source file or workspace root, Windows path normalization, and the
 * unresolvable error paths.
 */

import { describe, it, expect } from 'vitest';
import {
    getSourceCanvasDisplayPath,
    getSourceCanvasWorkspaceRelativePath,
    resolveSourceCanvasTarget,
    isSourceCanvasResolveError,
} from '../../src/react/features/chat/source-canvas/resolve';

const WS = [
    { id: 'ws-root', rootPath: '/home/u/proj' },
    { id: 'ws-pkg', rootPath: '/home/u/proj/packages/coc' },
];

describe('resolveSourceCanvasTarget', () => {
    it('uses an explicit wsId hint and leaves an absolute path unchanged', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '/anywhere/foo.ts', wsId: 'ws-explicit' },
            WS,
        );
        expect(isSourceCanvasResolveError(r)).toBe(false);
        expect(r).toEqual({ wsId: 'ws-explicit', path: '/anywhere/foo.ts' });
    });

    it('re-routes a group-hinted absolute path to the owning member workspace', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '/repos/nixl/src/hf3fs_utils.cpp', wsId: 'group-ml' },
            [
                { id: 'group-ml', rootPath: '/home/u/.coc/repos/group-ml' },
                { id: 'ws-nixl', rootPath: '/repos/nixl' },
            ],
        );

        expect(r).toEqual({
            wsId: 'ws-nixl',
            path: '/repos/nixl/src/hf3fs_utils.cpp',
        });
    });

    it('applies the owning-root rule to non-group workspace hints', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '/repos/current/src/index.ts', wsId: 'ws-old' },
            [
                { id: 'ws-old', rootPath: '/repos/old-clone' },
                { id: 'ws-current', rootPath: '/repos/current' },
            ],
        );

        expect(r).toEqual({
            wsId: 'ws-current',
            path: '/repos/current/src/index.ts',
        });
    });

    it('keeps a group hint for an absolute path inside the group root', () => {
        const r = resolveSourceCanvasTarget(
            {
                fullPath: '/home/u/.coc/repos/group-ml/notes/plan.md',
                wsId: 'group-ml',
            },
            [
                { id: 'group-ml', rootPath: '/home/u/.coc/repos/group-ml' },
                { id: 'ws-nixl', rootPath: '/repos/nixl' },
            ],
        );

        expect(r).toEqual({
            wsId: 'group-ml',
            path: '/home/u/.coc/repos/group-ml/notes/plan.md',
        });
    });

    it('keeps a group hint when no known workspace contains the absolute path', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '/outside/repo/file.ts', wsId: 'group-ml' },
            [
                { id: 'group-ml', rootPath: '/home/u/.coc/repos/group-ml' },
                { id: 'ws-nixl', rootPath: '/repos/nixl' },
            ],
        );

        expect(r).toEqual({ wsId: 'group-ml', path: '/outside/repo/file.ts' });
    });

    it('picks the workspace with the longest matching rootPath prefix', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '/home/u/proj/packages/coc/src/foo.ts' },
            WS,
        );
        expect(r).toEqual({
            wsId: 'ws-pkg',
            path: '/home/u/proj/packages/coc/src/foo.ts',
        });
    });

    it('matches the shorter root when the path is only under it', () => {
        const r = resolveSourceCanvasTarget({ fullPath: '/home/u/proj/README.md' }, WS);
        expect(r).toEqual({ wsId: 'ws-root', path: '/home/u/proj/README.md' });
    });

    it('falls back to the first workspace when no rootPath matches', () => {
        const r = resolveSourceCanvasTarget({ fullPath: '/elsewhere/x.ts' }, WS);
        expect(r).toEqual({ wsId: 'ws-root', path: '/elsewhere/x.ts' });
    });

    it('does not match sibling paths that only share a root prefix', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '/home/u/proj-other/src/foo.ts' },
            [
                { id: 'ws-proj', rootPath: '/home/u/proj' },
                { id: 'ws-home', rootPath: '/home/u' },
            ],
        );
        expect(r).toEqual({ wsId: 'ws-home', path: '/home/u/proj-other/src/foo.ts' });
    });

    it('returns an error (with attempted path) when there are no workspaces', () => {
        const r = resolveSourceCanvasTarget({ fullPath: '/elsewhere/x.ts' }, []);
        expect(isSourceCanvasResolveError(r)).toBe(true);
        expect(r).toEqual({ error: 'No workspace available', attemptedPath: '/elsewhere/x.ts' });
    });

    it('resolves a relative path against the source file directory', () => {
        const r = resolveSourceCanvasTarget(
            {
                fullPath: './util/helper.ts',
                sourceFilePath: '/home/u/proj/packages/coc/src/index.ts',
            },
            WS,
        );
        expect(r).toEqual({
            wsId: 'ws-pkg',
            path: '/home/u/proj/packages/coc/src/util/helper.ts',
        });
    });

    it('resolves a `../` relative path against the source file directory', () => {
        const r = resolveSourceCanvasTarget(
            {
                fullPath: '../shared/types.ts',
                sourceFilePath: '/home/u/proj/packages/coc/src/index.ts',
            },
            WS,
        );
        expect(r).toEqual({
            wsId: 'ws-pkg',
            path: '/home/u/proj/packages/coc/shared/types.ts',
        });
    });

    it('honors a wsId hint even for a relative path with a source file', () => {
        const r = resolveSourceCanvasTarget(
            {
                fullPath: './a.ts',
                sourceFilePath: '/home/u/proj/src/index.ts',
                wsId: 'ws-hint',
            },
            WS,
        );
        expect(r).toEqual({ wsId: 'ws-hint', path: '/home/u/proj/src/a.ts' });
    });

    it('resolves a workspace-relative path against the hinted workspace root', () => {
        const r = resolveSourceCanvasTarget({ fullPath: 'src/foo.ts', wsId: 'ws-pkg' }, WS);
        expect(r).toEqual({
            wsId: 'ws-pkg',
            path: '/home/u/proj/packages/coc/src/foo.ts',
        });
    });

    it('leaves a repo-group relative path unanchored for ordered server probing', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: 'src/plugins/hf3fs/hf3fs_utils.cpp', wsId: 'group-ml' },
            [
                { id: 'group-ml', rootPath: '/home/u/.coc/repos/group-ml' },
                { id: 'ws-nixl', rootPath: '/home/u/projects/nixl' },
            ],
        );
        expect(r).toEqual({
            wsId: 'group-ml',
            path: 'src/plugins/hf3fs/hf3fs_utils.cpp',
        });
    });

    it('resolves a workspace-relative path against the first workspace root without a hint', () => {
        const r = resolveSourceCanvasTarget({ fullPath: 'src/foo.ts' }, WS);
        expect(r).toEqual({
            wsId: 'ws-root',
            path: '/home/u/proj/src/foo.ts',
        });
    });

    it('returns an error for an unrooted relative path with an unknown workspace hint', () => {
        const r = resolveSourceCanvasTarget({ fullPath: 'src/foo.ts', wsId: 'missing-ws' }, WS);
        expect(isSourceCanvasResolveError(r)).toBe(true);
        expect(r).toEqual({ error: 'No workspace root available', attemptedPath: 'src/foo.ts' });
    });

    it('keeps a relative path relative for an unlisted sandbox workspace, so its server probes the checkouts', () => {
        expect(resolveSourceCanvasTarget({ fullPath: 'packages/a/Row.tsx', wsId: 'sandbox-sb1' }, WS))
            .toEqual({ wsId: 'sandbox-sb1', path: 'packages/a/Row.tsx' });
        // The Projects look pins a remote sandbox chat's owner with no root.
        expect(resolveSourceCanvasTarget({ fullPath: './src/x.ts', wsId: 'sandbox-sb1' }, [{ id: 'sandbox-sb1' }, ...WS]))
            .toEqual({ wsId: 'sandbox-sb1', path: './src/x.ts' });
    });

    it('anchors a sandbox relative path at the sandbox root when the root is known', () => {
        expect(resolveSourceCanvasTarget({ fullPath: 'src/x.ts', wsId: 'sandbox-sb1' }, [{ id: 'sandbox-sb1', rootPath: '/sb/sb1' }]))
            .toEqual({ wsId: 'sandbox-sb1', path: '/sb/sb1/src/x.ts' });
    });

    it('normalizes Windows backslashes for prefix matching', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: 'C:\\work\\proj\\src\\foo.ts' },
            [{ id: 'ws-win', rootPath: 'C:/work/proj' }],
        );
        expect(r).toEqual({ wsId: 'ws-win', path: 'C:\\work\\proj\\src\\foo.ts' });
    });

    it('normalizes file:// URLs before workspace matching', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: 'file:///C:/work/proj/src/foo.ts#L42' },
            [{ id: 'ws-win', rootPath: 'C:/work/proj' }],
        );
        expect(r).toEqual({ wsId: 'ws-win', path: 'C:/work/proj/src/foo.ts' });
    });

    it('resolves a Windows workspace-relative path against the hinted workspace root', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: 'src\\foo.ts', wsId: 'ws-win' },
            [{ id: 'ws-win', rootPath: 'C:\\work\\proj' }],
        );
        expect(r).toEqual({ wsId: 'ws-win', path: 'C:/work/proj/src/foo.ts' });
    });

    // ── WSL workspaces (Windows host, `\\wsl$\<distro>\...` root) ────────────
    const WSL_WS = [
        { id: 'ws-wsl', rootPath: '\\\\wsl$\\Ubuntu-24.04\\home\\yihengtao\\projects\\mini-sglang' },
    ];

    it('keeps the UNC prefix when anchoring a workspace-relative path at a WSL root', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: 'python/minisgl/models/qwen3_moe.py', wsId: 'ws-wsl' },
            WSL_WS,
        );
        expect(r).toEqual({
            wsId: 'ws-wsl',
            path: '//wsl$/Ubuntu-24.04/home/yihengtao/projects/mini-sglang/python/minisgl/models/qwen3_moe.py',
        });
    });

    it('keeps the UNC prefix when resolving a `../` ref inside a WSL workspace', () => {
        const r = resolveSourceCanvasTarget(
            {
                fullPath: '../README.md',
                sourceFilePath: '//wsl$/Ubuntu-24.04/home/yihengtao/projects/mini-sglang/python/main.py',
            },
            WSL_WS,
        );
        expect(r).toEqual({
            wsId: 'ws-wsl',
            path: '//wsl$/Ubuntu-24.04/home/yihengtao/projects/mini-sglang/README.md',
        });
    });

    it('re-roots a Linux absolute path onto the matching WSL workspace share', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '/home/yihengtao/projects/mini-sglang/python/main.py' },
            WSL_WS,
        );
        expect(r).toEqual({
            wsId: 'ws-wsl',
            path: '//wsl$/Ubuntu-24.04/home/yihengtao/projects/mini-sglang/python/main.py',
        });
    });

    it('re-roots a Linux absolute path through the hinted WSL workspace', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '/home/yihengtao/projects/mini-sglang/python/main.py', wsId: 'ws-wsl' },
            [{ id: 'ws-other', rootPath: '\\\\wsl$\\Debian\\home\\yihengtao\\projects\\mini-sglang' }, ...WSL_WS],
        );
        expect(r).toEqual({
            wsId: 'ws-wsl',
            path: '//wsl$/Ubuntu-24.04/home/yihengtao/projects/mini-sglang/python/main.py',
        });
    });

    it('leaves a Linux absolute path alone when it is outside every WSL root', () => {
        const r = resolveSourceCanvasTarget({ fullPath: '/etc/hosts' }, WSL_WS);
        expect(r).toEqual({ wsId: 'ws-wsl', path: '/etc/hosts' });
    });

    it('leaves Linux paths alone on a plain Linux host', () => {
        const r = resolveSourceCanvasTarget({ fullPath: '/home/u/proj/src/foo.ts' }, WS);
        expect(r).toEqual({ wsId: 'ws-root', path: '/home/u/proj/src/foo.ts' });
    });

    it('shows a WSL file as workspace-relative in the canvas header', () => {
        expect(getSourceCanvasDisplayPath(
            '//wsl$/Ubuntu-24.04/home/yihengtao/projects/mini-sglang/python/main.py',
            WSL_WS[0].rootPath,
        )).toBe('python/main.py');
    });

    // ── Tilde-prefixed CoC note hrefs ────────────────────────────────────────
    const HOME_WS = [
        { id: 'ws-hcv3mg', rootPath: '/Users/yihengtao/.coc/repos/ws-hcv3mg' },
    ];

    it('expands `~/.coc/repos/<wsId>/...` through the hinted workspace home', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '~/.coc/repos/ws-hcv3mg/notes/Plans/foo.md', wsId: 'ws-hcv3mg' },
            HOME_WS,
        );
        expect(r).toEqual({
            wsId: 'ws-hcv3mg',
            path: '/Users/yihengtao/.coc/repos/ws-hcv3mg/notes/Plans/foo.md',
        });
    });

    it('expands a tilde href without a wsId hint via prefix matching', () => {
        const r = resolveSourceCanvasTarget(
            { fullPath: '~/.coc/repos/ws-hcv3mg/src/foo.ts' },
            HOME_WS,
        );
        expect(r).toEqual({
            wsId: 'ws-hcv3mg',
            path: '/Users/yihengtao/.coc/repos/ws-hcv3mg/src/foo.ts',
        });
    });

    it('derives home from the hinted workspace in multi-repo (remote-clone home differs)', () => {
        const multi = [
            { id: 'ws-local', rootPath: '/Users/local/.coc/repos/ws-local' },
            { id: 'ws-remote', rootPath: '/home/remote/.coc/repos/ws-remote' },
        ];
        const r = resolveSourceCanvasTarget(
            { fullPath: '~/.coc/repos/ws-remote/notes/r.md', wsId: 'ws-remote' },
            multi,
        );
        expect(r).toEqual({
            wsId: 'ws-remote',
            path: '/home/remote/.coc/repos/ws-remote/notes/r.md',
        });
    });
});

describe('getSourceCanvasDisplayPath', () => {
    it('returns a path relative to the workspace root when the file is inside it', () => {
        expect(getSourceCanvasDisplayPath(
            '/home/u/proj/packages/coc/src/foo.ts',
            '/home/u/proj',
        )).toBe('packages/coc/src/foo.ts');
    });

    it('keeps the absolute path when the file is outside the workspace root', () => {
        expect(getSourceCanvasDisplayPath(
            '/home/u/other/src/foo.ts',
            '/home/u/proj',
        )).toBe('/home/u/other/src/foo.ts');
    });

    it('keeps the absolute path when no workspace root is available', () => {
        expect(getSourceCanvasDisplayPath('/home/u/proj/src/foo.ts', '')).toBe(
            '/home/u/proj/src/foo.ts',
        );
        expect(getSourceCanvasDisplayPath('/home/u/proj/src/foo.ts', null)).toBe(
            '/home/u/proj/src/foo.ts',
        );
    });

    it('handles Windows separators and returns a forward-slash relative path', () => {
        expect(getSourceCanvasDisplayPath(
            'C:\\work\\proj\\src\\foo.ts',
            'C:/work/proj',
        )).toBe('src/foo.ts');
    });

    it('handles trailing root separators without matching sibling paths', () => {
        expect(getSourceCanvasDisplayPath(
            '/home/u/proj/src/foo.ts',
            '/home/u/proj/',
        )).toBe('src/foo.ts');
        expect(getSourceCanvasDisplayPath(
            '/home/u/project/src/foo.ts',
            '/home/u/proj/',
        )).toBe('/home/u/project/src/foo.ts');
    });
});

describe('getSourceCanvasWorkspaceRelativePath', () => {
    it('returns dot when the path is exactly the workspace root', () => {
        expect(getSourceCanvasWorkspaceRelativePath('/home/u/proj', '/home/u/proj')).toBe('.');
        expect(getSourceCanvasWorkspaceRelativePath('/home/u/proj/', '/home/u/proj')).toBe('.');
    });

    it('returns a workspace-relative path for descendants', () => {
        expect(getSourceCanvasWorkspaceRelativePath(
            '/home/u/proj/packages/coc',
            '/home/u/proj',
        )).toBe('packages/coc');
    });

    it('keeps an absolute path outside the workspace root so the server can reject it', () => {
        expect(getSourceCanvasWorkspaceRelativePath(
            '/home/u/other',
            '/home/u/proj',
        )).toBe('/home/u/other');
    });

    it('handles Windows root paths', () => {
        expect(getSourceCanvasWorkspaceRelativePath(
            'C:\\work\\proj',
            'C:/work/proj',
        )).toBe('.');
        expect(getSourceCanvasWorkspaceRelativePath(
            'C:\\work\\proj\\src',
            'C:/work/proj',
        )).toBe('src');
    });
});
