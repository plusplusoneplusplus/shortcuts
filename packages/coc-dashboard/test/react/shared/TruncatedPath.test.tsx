import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TruncatedPath } from '../../../src/react/ui/TruncatedPath';

describe('TruncatedPath', () => {
    it('renders nothing for empty path', () => {
        const { container } = render(<TruncatedPath path="" />);
        expect(container.innerHTML).toBe('');
    });

    it('renders filename only when path has no directory', () => {
        render(<TruncatedPath path="README.md" />);
        const el = screen.getByTitle('README.md');
        expect(el).toBeDefined();
        expect(el.textContent).toBe('README.md');
        expect(el.children).toHaveLength(1);
    });

    it('splits path into directory prefix and filename', () => {
        render(<TruncatedPath path="packages/coc/src/index.ts" />);
        const el = screen.getByTitle('packages/coc/src/index.ts');
        expect(el).toBeDefined();
        expect(el.children).toHaveLength(2);
        expect(el.children[0].textContent).toBe('packages/coc/src/');
        expect(el.children[1].textContent).toBe('index.ts');
    });

    // Regression: the directory span could not shrink below its text, so long
    // paths clipped the filename instead of the directory.
    it('lets the directory shrink and clip so the filename stays visible', () => {
        render(<TruncatedPath path="a/b/c/file.ts" />);
        const dirSpan = screen.getByTitle('a/b/c/file.ts').children[0] as HTMLElement;
        for (const cls of ['min-w-0', 'flex-shrink', 'overflow-hidden', 'text-ellipsis']) {
            expect(dirSpan.className.split(' ')).toContain(cls);
        }
    });

    it('uses a custom title when given', () => {
        render(<TruncatedPath path="a/file.ts" title="custom tip" />);
        expect(screen.getByTitle('custom tip').textContent).toBe('a/file.ts');
    });

    it('handles root-level file (leading slash)', () => {
        render(<TruncatedPath path="/file.ts" />);
        const el = screen.getByTitle('/file.ts');
        // leading empty segment + filename => dir="/", shows 2 children
        expect(el.children).toHaveLength(2);
        expect(el.children[0].textContent).toBe('/');
        expect(el.children[1].textContent).toBe('file.ts');
    });

    // --- JS-level middle-truncation tests ---

    it('does not truncate paths with exactly maxSegments dir segments', () => {
        const path = 'a/b/c/d/e/file.ts'; // 5 dir segments = default maxSegments
        render(<TruncatedPath path={path} />);
        const el = screen.getByTitle(path);
        expect(el.children[0].textContent).toBe('a/b/c/d/e/');
        expect(el.children[1].textContent).toBe('file.ts');
    });

    it('middle-truncates deeply nested paths (default maxSegments=5)', () => {
        const path = 'packages/coc/src/server/spa/client/react/features/templates/hooks/useScriptTemplates.ts';
        render(<TruncatedPath path={path} />);
        const el = screen.getByTitle(path);
        // 10 dir segments > 5: head=3, tail=2 → packages/coc/src/…/templates/hooks/
        expect(el.children[0].textContent).toBe('packages/coc/src/…/templates/hooks/');
        expect(el.children[1].textContent).toBe('useScriptTemplates.ts');
    });

    it('respects custom maxSegments prop', () => {
        const path = 'a/b/c/d/e/f/file.ts'; // 6 dir segments
        render(<TruncatedPath path={path} maxSegments={3} />);
        const el = screen.getByTitle(path);
        // maxSegments=3: head=2, tail=1 → a/b/…/f/
        expect(el.children[0].textContent).toBe('a/b/…/f/');
        expect(el.children[1].textContent).toBe('file.ts');
    });

    it('handles maxSegments=1', () => {
        const path = 'a/b/c/d/file.ts'; // 4 dir segments
        render(<TruncatedPath path={path} maxSegments={1} />);
        const el = screen.getByTitle(path);
        // head=1, tail=0 → a/…/
        expect(el.children[0].textContent).toBe('a/…/');
        expect(el.children[1].textContent).toBe('file.ts');
    });

    it('handles Windows-style backslash paths', () => {
        const path = 'packages\\coc\\src\\server\\spa\\client\\react\\hooks\\useScriptTemplates.ts';
        render(<TruncatedPath path={path} />);
        const el = screen.getByTitle(path);
        // 8 dir segments > 5: head=3, tail=2 → packages\coc\src\…\react\hooks\
        expect(el.children[0].textContent).toBe('packages\\coc\\src\\…\\react\\hooks\\');
        expect(el.children[1].textContent).toBe('useScriptTemplates.ts');
    });

    it('title tooltip always shows the full untruncated path', () => {
        const path = 'a/b/c/d/e/f/g/h/deep.tsx';
        render(<TruncatedPath path={path} />);
        const el = screen.getByTitle(path);
        expect(el.getAttribute('title')).toBe(path);
    });
});
