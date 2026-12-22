import { describe, it, expect } from 'vitest';
import { filterGitMetadataFolders, isGitMetadataFolder, type TaskFolder } from '../../src/react/tasks/taskFolders';

function makeFolder(overrides: Partial<TaskFolder> & { name: string }): TaskFolder {
    return {
        relativePath: overrides.name,
        children: [],
        documentGroups: [],
        singleDocuments: [],
        ...overrides,
    };
}

describe('isGitMetadataFolder', () => {
    it('returns true for folder with name .git', () => {
        expect(isGitMetadataFolder(makeFolder({ name: '.git', relativePath: '.git' }))).toBe(true);
    });

    it('returns true for nested .git in relativePath (forward slash)', () => {
        expect(isGitMetadataFolder(makeFolder({ name: 'objects', relativePath: 'modules/.git/objects' }))).toBe(true);
    });

    it('returns true for nested .git in relativePath (backslash)', () => {
        expect(isGitMetadataFolder(makeFolder({ name: 'b', relativePath: 'a\\.git\\b' }))).toBe(true);
    });

    it('returns false for regular folder', () => {
        expect(isGitMetadataFolder(makeFolder({ name: 'src', relativePath: 'src' }))).toBe(false);
    });

    it('returns false for .github (substring, not exact segment)', () => {
        expect(isGitMetadataFolder(makeFolder({ name: '.github', relativePath: '.github' }))).toBe(false);
    });

    it('returns false for .gitignore folder name', () => {
        expect(isGitMetadataFolder(makeFolder({ name: '.gitignore', relativePath: '.gitignore' }))).toBe(false);
    });

    it('handles empty relativePath', () => {
        expect(isGitMetadataFolder(makeFolder({ name: 'src', relativePath: '' }))).toBe(false);
    });

    it('handles folder where only name is .git (empty relativePath)', () => {
        expect(isGitMetadataFolder(makeFolder({ name: '.git', relativePath: '' }))).toBe(true);
    });
});

describe('filterGitMetadataFolders', () => {
    it('removes .git folders recursively and preserves non-git hidden folders', () => {
        const tree: TaskFolder = {
            name: 'tasks',
            relativePath: '',
            children: [
                {
                    name: '.git',
                    relativePath: '.git',
                    children: [
                        {
                            name: 'hooks',
                            relativePath: '.git/hooks',
                            children: [],
                            documentGroups: [],
                            singleDocuments: [],
                        },
                    ],
                    documentGroups: [],
                    singleDocuments: [],
                },
                {
                    name: '.github',
                    relativePath: '.github',
                    children: [],
                    documentGroups: [],
                    singleDocuments: [],
                },
                {
                    name: 'feature',
                    relativePath: 'feature',
                    children: [
                        {
                            name: '.git',
                            relativePath: 'feature/.git',
                            children: [],
                            documentGroups: [],
                            singleDocuments: [],
                        },
                        {
                            name: 'docs',
                            relativePath: 'feature/docs',
                            children: [],
                            documentGroups: [],
                            singleDocuments: [],
                        },
                    ],
                    documentGroups: [],
                    singleDocuments: [],
                },
            ],
            documentGroups: [],
            singleDocuments: [],
        };

        const filtered = filterGitMetadataFolders(tree);

        expect(filtered.children.map((child) => child.name)).toEqual(['.github', 'feature']);
        expect(filtered.children[1].children.map((child) => child.name)).toEqual(['docs']);
    });

    it('detects .git folders from Windows-style relative paths', () => {
        const windowsGitFolder: TaskFolder = {
            name: 'hooks',
            relativePath: 'feature\\.git\\hooks',
            children: [],
            documentGroups: [],
            singleDocuments: [],
        };

        expect(isGitMetadataFolder(windowsGitFolder)).toBe(true);
    });
});

describe('filterGitMetadataFolders edge cases', () => {
    it('returns folder with empty children when all children are git folders', () => {
        const folder = makeFolder({
            name: 'root',
            relativePath: '',
            children: [
                makeFolder({ name: '.git', relativePath: '.git' }),
            ],
        });
        const filtered = filterGitMetadataFolders(folder);
        expect(filtered.children).toHaveLength(0);
    });

    it('handles folder with empty children array', () => {
        const folder = makeFolder({ name: 'empty', relativePath: 'empty', children: [] });
        const filtered = filterGitMetadataFolders(folder);
        expect(filtered.children).toHaveLength(0);
    });

    it('handles folder with children: undefined (Array.isArray guard)', () => {
        const folder = makeFolder({ name: 'broken', relativePath: 'broken' });
        (folder as any).children = undefined;
        const filtered = filterGitMetadataFolders(folder);
        expect(filtered.children).toHaveLength(0);
    });

    it('preserves non-git children while removing git children', () => {
        const folder = makeFolder({
            name: 'root',
            relativePath: '',
            children: [
                makeFolder({ name: '.git', relativePath: '.git' }),
                makeFolder({ name: 'src', relativePath: 'src' }),
                makeFolder({ name: 'docs', relativePath: 'docs' }),
            ],
        });
        const filtered = filterGitMetadataFolders(folder);
        expect(filtered.children.map(c => c.name)).toEqual(['src', 'docs']);
    });
});
