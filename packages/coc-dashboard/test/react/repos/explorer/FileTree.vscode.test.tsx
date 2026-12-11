// @vitest-environment jsdom
/**
 * VS Code-style tree behaviour: compact folder rows, keyboard navigation
 * (←/→ in and out, Home/End, type-ahead), Git decorations, indent guides and
 * windowing past the virtualization threshold.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('../../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: { tree: vi.fn(() => new Promise(() => {})), searchFiles: vi.fn(), reveal: vi.fn() },
}));

import {
    FileTree,
    flattenTreeRows,
    findTypeAheadMatch,
    TREE_VIRTUALIZE_THRESHOLD,
    type FileTreeProps,
} from '../../../../src/react/features/repo-detail/explorer/FileTree';
import { buildGitDecorations } from '../../../../src/react/features/repo-detail/explorer/explorerGitDecorations';
import type { TreeEntry } from '../../../../src/react/features/repo-detail/explorer/types';

const dir = (path: string): TreeEntry => ({ name: path.split('/').pop()!, type: 'dir', path });
const file = (path: string): TreeEntry => ({ name: path.split('/').pop()!, type: 'file', path });

const ROOT = [dir('src'), dir('docs'), file('README.md')];
const CHILDREN = new Map<string, TreeEntry[]>([
    ['src', [dir('src/react')]],
    ['src/react', [dir('src/react/ui')]],
    ['src/react/ui', [file('src/react/ui/Button.tsx'), file('src/react/ui/cn.ts')]],
    ['docs', [file('docs/guide.md'), file('docs/api.md')]],
]);

function renderTree(overrides: Partial<FileTreeProps> = {}) {
    const props: FileTreeProps = {
        workspaceId: 'ws',
        entries: ROOT,
        selectedPath: null,
        expandedPaths: new Set(['src']),
        childrenMap: CHILDREN,
        onSelect: vi.fn(),
        onToggle: vi.fn(),
        onFileOpen: vi.fn(),
        onChildrenLoaded: vi.fn(),
        ...overrides,
    };
    return { props, ...render(<FileTree {...props} />) };
}

function press(key: string, init: Partial<KeyboardEventInit> = {}) {
    fireEvent.keyDown(screen.getByTestId('file-tree-scroll'), { key, ...init });
}

function focusedPath(): string | null {
    const row = document.querySelector('[role="treeitem"].outline');
    return row?.getAttribute('data-testid')?.replace('tree-node-', '') ?? null;
}

beforeEach(() => cleanup());

describe('flattenTreeRows', () => {
    it('collapses a chain of single-folder children into one compact row', () => {
        const rows = flattenTreeRows(ROOT, new Set(['src']), CHILDREN);
        expect(rows.map(r => [r.entry.path, r.depth, r.chain.length])).toEqual([
            ['src/react/ui', 0, 3],
            ['src/react/ui/Button.tsx', 1, 1],
            ['src/react/ui/cn.ts', 1, 1],
            ['docs', 0, 1],
            ['README.md', 0, 1],
        ]);
        expect(rows[1].parentPath).toBe('src/react/ui');
    });

    it('keeps one folder per row while filtering, or when compaction is off', () => {
        const filtered = flattenTreeRows(ROOT, new Set(['src', 'src/react', 'src/react/ui']), CHILDREN, 'button');
        expect(filtered.map(r => r.entry.path)).toEqual(['src', 'src/react', 'src/react/ui', 'src/react/ui/Button.tsx']);
        const plain = flattenTreeRows(ROOT, new Set(['src']), CHILDREN, '', false, false);
        expect(plain[0].chain).toHaveLength(1);
    });

    it('stops compacting at a folder whose children are not loaded yet', () => {
        const rows = flattenTreeRows([dir('a')], new Set(), new Map([['a', [dir('a/b')]]]));
        expect(rows.map(r => r.entry.path)).toEqual(['a/b']);
        expect(rows[0].chain.map(c => c.path)).toEqual(['a', 'a/b']);
    });
});

describe('findTypeAheadMatch', () => {
    const rows = flattenTreeRows(ROOT, new Set(['docs']), CHILDREN, '', false, false);
    // src, docs, docs/guide.md, docs/api.md, README.md
    it('jumps to the next row starting with the typed letters, wrapping', () => {
        expect(findTypeAheadMatch(rows, 0, 'r')).toBe(4);
        expect(findTypeAheadMatch(rows, 4, 's')).toBe(0);
        expect(findTypeAheadMatch(rows, 0, 'gu')).toBe(2);
        expect(findTypeAheadMatch(rows, 0, 'zz')).toBe(-1);
    });

    it('cycles rows sharing a letter when the same letter repeats', () => {
        expect(findTypeAheadMatch(rows, 1, 'dd')).toBe(1); // only one row starts with d: stays
        expect(findTypeAheadMatch(rows, 0, 'd')).toBe(1);
    });
});

describe('FileTree rendering', () => {
    it('shows a compact row as its folder names joined by slashes and toggles its first folder', () => {
        const { props } = renderTree();
        const row = screen.getByTestId('tree-node-src/react/ui');
        expect(row.textContent).toContain('src / react / ui');
        expect(row).toHaveAttribute('aria-expanded', 'true');
        fireEvent.click(row);
        expect(props.onToggle).toHaveBeenCalledWith('src');
        expect(props.onSelect).toHaveBeenCalledWith('src/react/ui', true);
    });

    it('draws one indent guide per level and highlights the selected file\'s folder', () => {
        renderTree({ selectedPath: 'src/react/ui/cn.ts' });
        const guides = screen.getByTestId('tree-node-src/react/ui/cn.ts').querySelectorAll('[data-testid="tree-indent-guide"]');
        expect(guides).toHaveLength(1);
        expect(guides[0].className).toContain('bg-[#a9a9a9]');
        const other = screen.getByTestId('tree-node-README.md').querySelectorAll('[data-testid="tree-indent-guide"]');
        expect(other).toHaveLength(0);
    });

    it('colours changed files and marks their folders', () => {
        const decorations = buildGitDecorations([
            { filePath: '/repo/src/react/ui/cn.ts', status: 'M', stage: 'unstaged', repositoryRoot: '/repo', repositoryName: 'repo' },
            { filePath: '/repo/docs/new.md', status: '?', stage: 'untracked', repositoryRoot: '/repo', repositoryName: 'repo' },
        ]);
        renderTree({ gitDecorations: decorations });
        expect(screen.getByTestId('tree-node-git-src/react/ui/cn.ts').textContent).toBe('M');
        expect(screen.getByTestId('tree-node-src/react/ui/cn.ts').className).toContain('text-[#895503]');
        expect(screen.getByTestId('tree-node-git-dot-src/react/ui')).toBeInTheDocument();
        expect(screen.getByTestId('tree-node-git-dot-docs')).toBeInTheDocument();
        expect(screen.queryByTestId('tree-node-git-README.md')).not.toBeInTheDocument();
    });
});

describe('FileTree keyboard', () => {
    it('moves with arrows, Home and End', () => {
        renderTree();
        press('ArrowDown');
        expect(focusedPath()).toBe('src/react/ui');
        press('End');
        expect(focusedPath()).toBe('README.md');
        press('Home');
        expect(focusedPath()).toBe('src/react/ui');
    });

    it('steps into an expanded folder with → and back out to the parent with ←', () => {
        const { props } = renderTree();
        press('ArrowDown');
        press('ArrowRight');
        expect(focusedPath()).toBe('src/react/ui/Button.tsx');
        press('ArrowLeft');
        expect(focusedPath()).toBe('src/react/ui');
        press('ArrowLeft');
        expect(props.onToggle).toHaveBeenCalledWith('src');
    });

    it('expands a collapsed folder with → and toggles folders with Enter', () => {
        const { props } = renderTree();
        press('End');
        press('ArrowUp');
        expect(focusedPath()).toBe('docs');
        press('ArrowRight');
        expect(props.onToggle).toHaveBeenLastCalledWith('docs');
        press('Enter');
        expect(props.onToggle).toHaveBeenCalledTimes(2);
        expect(props.onSelect).toHaveBeenLastCalledWith('docs', true);
    });

    it('jumps to a row by typing its name', () => {
        const { props } = renderTree();
        press('r');
        expect(focusedPath()).toBe('README.md');
        press('Enter');
        expect(props.onFileOpen).toHaveBeenCalledWith(file('README.md'));
    });
});

describe('FileTree windowing', () => {
    it('renders every row below the threshold and only a window above it', () => {
        const many = Array.from({ length: TREE_VIRTUALIZE_THRESHOLD + 50 }, (_, i) => file(`f${String(i).padStart(4, '0')}.ts`));
        renderTree({ entries: many, expandedPaths: new Set() });
        const scroll = screen.getByTestId('file-tree-scroll');
        expect(scroll).toHaveAttribute('data-virtualized', 'true');
        expect(screen.queryAllByRole('treeitem').length).toBeLessThan(many.length);
        cleanup();
        renderTree({ entries: many.slice(0, 20), expandedPaths: new Set() });
        expect(screen.getAllByRole('treeitem')).toHaveLength(20);
    });
});
