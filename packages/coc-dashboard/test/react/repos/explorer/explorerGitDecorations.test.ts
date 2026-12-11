import { describe, it, expect } from 'vitest';
import { buildGitDecorations } from '../../../../src/react/features/repo-detail/explorer/explorerGitDecorations';

const change = (filePath: string, status: string, stage = 'unstaged', repositoryRoot = '/w/repo') =>
    ({ filePath, status, stage, repositoryRoot, repositoryName: 'repo' });

describe('buildGitDecorations', () => {
    it('maps statuses to VS Code letters and tones on repo-relative paths', () => {
        const { files } = buildGitDecorations([
            change('/w/repo/a.ts', 'M'),
            change('/w/repo/b.ts', '?', 'untracked'),
            change('/w/repo/c.ts', 'A', 'staged'),
            change('/w/repo/d.ts', 'D'),
            change('/w/repo/e.ts', 'R', 'staged'),
            change('/w/repo/f.ts', 'U'),
        ]);
        expect(Object.fromEntries([...files].map(([path, d]) => [path, `${d.letter}:${d.tone}`]))).toEqual({
            'a.ts': 'M:modified', 'b.ts': 'U:untracked', 'c.ts': 'A:added',
            'd.ts': 'D:deleted', 'e.ts': 'R:renamed', 'f.ts': '!:conflict',
        });
    });

    it('keeps the strongest status for a file changed in two stages', () => {
        const { files } = buildGitDecorations([change('/w/repo/a.ts', 'A', 'staged'), change('/w/repo/a.ts', 'M')]);
        expect(files.get('a.ts')?.letter).toBe('M');
    });

    it('marks every ancestor folder with the strongest tone below it', () => {
        const { folders } = buildGitDecorations([
            change('/w/repo/src/ui/new.ts', '?', 'untracked'),
            change('/w/repo/src/lib/x.ts', 'M'),
        ]);
        expect(folders.get('src')).toBe('modified');
        expect(folders.get('src/ui')).toBe('untracked');
        expect(folders.get('src/lib')).toBe('modified');
        expect(folders.has('')).toBe(false);
    });

    it('resolves submodule changes against the outermost repository root, on Windows paths too', () => {
        const { files } = buildGitDecorations([
            change('C:\\w\\repo\\top.ts', 'M', 'unstaged', 'C:\\w\\repo'),
            change('C:\\w\\repo\\packages\\kit\\a.ts', 'M', 'unstaged', 'C:\\w\\repo\\packages\\kit'),
        ]);
        expect([...files.keys()].sort()).toEqual(['packages/kit/a.ts', 'top.ts']);
    });

    it('returns empty maps for no changes', () => {
        const empty = buildGitDecorations([]);
        expect(empty.files.size).toBe(0);
        expect(empty.folders.size).toBe(0);
    });
});
