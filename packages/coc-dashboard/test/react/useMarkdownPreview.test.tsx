/**
 * Verifies:
 * - HTML rendering via the shared renderMarkdown
 * - stripFrontmatter option forwarding
 * - Loading state suppresses rendering
 * - Empty content returns empty HTML
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useMarkdownPreview } from '../../src/react/hooks/ui/useMarkdownPreview';
import { useCodeBlockActions } from '../../src/react/hooks/ui/useCodeBlockActions';
import { useMermaid } from '../../src/react/hooks/ui/useMermaid';

// Mock useMermaid since it requires DOM manipulation
vi.mock('../../src/react/hooks/ui/useMermaid', () => ({
    useMermaid: vi.fn(),
}));

// Mock useCodeBlockActions since it requires DOM event delegation
vi.mock('../../src/react/hooks/ui/useCodeBlockActions', () => ({
    useCodeBlockActions: vi.fn(),
}));

describe('useMarkdownPreview', () => {
    const createRef = (el?: HTMLElement) => ({
        current: el ?? null,
    });

    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('renders markdown content to HTML', () => {
        const containerRef = createRef();
        const { result } = renderHook(() =>
            useMarkdownPreview({
                content: '# Hello\n\nWorld',
                containerRef,
            })
        );

        expect(result.current.html).toContain('Hello');
        expect(result.current.html).toContain('data-line-start=');
    });

    it('returns empty HTML when content is empty', () => {
        const containerRef = createRef();
        const { result } = renderHook(() =>
            useMarkdownPreview({
                content: '',
                containerRef,
            })
        );

        expect(result.current.html).toBe('');
    });

    it('returns empty HTML when loading is true', () => {
        const containerRef = createRef();
        const { result } = renderHook(() =>
            useMarkdownPreview({
                content: '# Hello',
                containerRef,
                loading: true,
            })
        );

        expect(result.current.html).toBe('');
    });

    it('strips frontmatter when option is set', () => {
        const containerRef = createRef();
        const content = '---\ntitle: Test\n---\n\n# Hello';
        const { result } = renderHook(() =>
            useMarkdownPreview({
                content,
                containerRef,
                stripFrontmatter: true,
            })
        );

        expect(result.current.html).toContain('Hello');
        expect(result.current.html).not.toContain('title: Test');
    });

    it('preserves frontmatter when option is not set', () => {
        const containerRef = createRef();
        const content = '---\ntitle: Test\n---\n\n# Hello';
        const { result } = renderHook(() =>
            useMarkdownPreview({
                content,
                containerRef,
                stripFrontmatter: false,
            })
        );

        expect(result.current.html).toContain('title: Test');
    });

    it('updates HTML when content changes', () => {
        const containerRef = createRef();
        const { result, rerender } = renderHook(
            ({ content }) =>
                useMarkdownPreview({
                    content,
                    containerRef,
                }),
            { initialProps: { content: '# First' } }
        );

        const firstHtml = result.current.html;
        expect(firstHtml).toContain('First');

        rerender({ content: '# Second' });
        expect(result.current.html).toContain('Second');
        expect(result.current.html).not.toContain('First');
    });

    it('transitions from loading to rendered when loading becomes false', () => {
        const containerRef = createRef();
        const { result, rerender } = renderHook(
            ({ loading }) =>
                useMarkdownPreview({
                    content: '# Hello',
                    containerRef,
                    loading,
                }),
            { initialProps: { loading: true } }
        );

        expect(result.current.html).toBe('');

        rerender({ loading: false });
        expect(result.current.html).toContain('Hello');
    });

    it('renders code blocks in markdown', () => {
        const containerRef = createRef();
        const content = '```js\nconst x = 1;\n```';
        const { result } = renderHook(() =>
            useMarkdownPreview({
                content,
                containerRef,
            })
        );

        expect(result.current.html).toContain('const x = 1;');
    });

    it('does not call hljs.highlightElement on code blocks inside .code-block-container', () => {
        const highlightElementSpy = vi.fn();
        (window as any).hljs = {
            highlight: vi.fn((_code: string) => ({ value: _code })),
            highlightAuto: vi.fn((_code: string) => ({ value: _code, language: 'js' })),
            highlightElement: highlightElementSpy,
        };

        const container = document.createElement('div');
        const codeBlockContainer = document.createElement('div');
        codeBlockContainer.className = 'code-block-container';
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        pre.appendChild(code);
        codeBlockContainer.appendChild(pre);
        container.appendChild(codeBlockContainer);

        const containerRef = createRef(container);
        const content = '```yaml\n- name: test\n  description: hello\n```';

        renderHook(() =>
            useMarkdownPreview({ content, containerRef })
        );

        expect(highlightElementSpy).not.toHaveBeenCalled();

        delete (window as any).hljs;
    });

    it('calls useCodeBlockActions with containerRef', () => {
        const containerRef = createRef();
        const content = '```js\nconst x = 1;\n```';
        renderHook(() =>
            useMarkdownPreview({ content, containerRef })
        );

        expect(useCodeBlockActions).toHaveBeenCalled();
        const calls = (useCodeBlockActions as ReturnType<typeof vi.fn>).mock.calls;
        const lastCall = calls[calls.length - 1];
        expect(lastCall[0]).toBe(containerRef);
    });

    it('preserves code-line structure in rendered code blocks', () => {
        const containerRef = createRef();
        const content = '```yaml\n- name: test\n  description: hello\n```';
        const { result } = renderHook(() =>
            useMarkdownPreview({ content, containerRef })
        );

        expect(result.current.html).toContain('class="code-line"');
        expect(result.current.html).toContain('class="line-number"');
        expect(result.current.html).toContain('data-line="1"');
        expect(result.current.html).toContain('data-line="2"');
    });

    describe('source mode', () => {
        it('renders raw markdown as source-mode HTML', () => {
            const containerRef = createRef();
            const { result } = renderHook(() =>
                useMarkdownPreview({
                    content: '# Hello\n\nWorld',
                    containerRef,
                    viewMode: 'source',
                })
            );

            expect(result.current.html).not.toBe('');
            expect(result.current.html).toContain('source-mode-body');
        });

        it('source mode suppresses Mermaid rendering', () => {
            const container = document.createElement('div');
            const mermaidDiv = document.createElement('div');
            mermaidDiv.className = 'mermaid';
            container.appendChild(mermaidDiv);
            const containerRef = createRef(container);

            renderHook(() =>
                useMarkdownPreview({
                    content: '# Hello',
                    containerRef,
                    viewMode: 'source',
                })
            );

            const useMermaidMock = useMermaid as ReturnType<typeof vi.fn>;
            const calls = useMermaidMock.mock.calls;
            const lastCall = calls[calls.length - 1];
            expect(lastCall[0].current).toBeNull();
        });

        it('passes rendered HTML as the Mermaid content key', () => {
            const containerRef = createRef(document.createElement('div'));
            const { result, rerender } = renderHook(
                ({ content }) => useMarkdownPreview({ content, containerRef }),
                { initialProps: { content: '```mermaid\nflowchart TD\n  A --> B\n```' } },
            );

            const useMermaidMock = useMermaid as ReturnType<typeof vi.fn>;
            expect(useMermaidMock.mock.calls.at(-1)?.[1]).toBe(result.current.html);

            rerender({ content: '```mermaid\nflowchart TD\n  B --> C\n```' });
            expect(useMermaidMock.mock.calls.at(-1)?.[1]).toBe(result.current.html);
        });

        it('source mode suppresses hljs', () => {
            const highlightElementSpy = vi.fn();
            (window as any).hljs = {
                highlight: vi.fn((_code: string) => ({ value: _code })),
                highlightAuto: vi.fn((_code: string) => ({ value: _code, language: 'js' })),
                highlightElement: highlightElementSpy,
            };

            const container = document.createElement('div');
            const pre = document.createElement('pre');
            const code = document.createElement('code');
            pre.appendChild(code);
            container.appendChild(pre);
            const containerRef = createRef(container);

            renderHook(() =>
                useMarkdownPreview({
                    content: '# Hello',
                    containerRef,
                    viewMode: 'source',
                })
            );

            expect(highlightElementSpy).not.toHaveBeenCalled();

            delete (window as any).hljs;
        });

        it('source mode returns empty string for empty content', () => {
            const containerRef = createRef();
            const { result } = renderHook(() =>
                useMarkdownPreview({
                    content: '',
                    containerRef,
                    viewMode: 'source',
                })
            );

            expect(result.current.html).toBe('');
        });

        it('source mode suppresses output when loading is true', () => {
            const containerRef = createRef();
            const { result } = renderHook(() =>
                useMarkdownPreview({
                    content: '# Hello',
                    containerRef,
                    viewMode: 'source',
                    loading: true,
                })
            );

            expect(result.current.html).toBe('');
        });

        it('defaults to review mode when viewMode not specified', () => {
            const containerRef = createRef();
            const { result } = renderHook(() =>
                useMarkdownPreview({
                    content: '# Hello\n\nWorld',
                    containerRef,
                })
            );

            expect(result.current.html).toContain('data-line-start=');
        });

        it('switching from review to source updates html', () => {
            const containerRef = createRef();
            const { result, rerender } = renderHook(
                ({ viewMode }: { viewMode: 'review' | 'source' }) =>
                    useMarkdownPreview({
                        content: '# Hello\n\nWorld',
                        containerRef,
                        viewMode,
                    }),
                { initialProps: { viewMode: 'review' as const } }
            );

            const firstHtml = result.current.html;
            rerender({ viewMode: 'source' });

            expect(result.current.html).not.toBe(firstHtml);
        });
    });
});

describe('useMarkdownPreview comment marks', () => {
    it('highlights comments after render and removes them when the comments go away', async () => {
        const { render } = await import('@testing-library/react');
        const { useRef } = await import('react');
        function Host({ comments }: { comments: any[] }) {
            const ref = useRef<HTMLDivElement>(null);
            const { html } = useMarkdownPreview({ content: '# Title\n\nSome body text', containerRef: ref, comments });
            return <div ref={ref} data-testid="host" dangerouslySetInnerHTML={{ __html: html }} />;
        }
        const comment = { id: 'c1', status: 'open', selectedText: 'body', selection: { startLine: 3, startColumn: 6, endLine: 3, endColumn: 10 } };
        const { getByTestId, rerender } = render(<Host comments={[comment]} />);
        expect(getByTestId('host').querySelector('[data-comment-id="c1"]')?.textContent).toBe('body');
        rerender(<Host comments={[]} />);
        expect(getByTestId('host').querySelector('[data-comment-id]')).toBeNull();
        expect(getByTestId('host').querySelector('p')?.textContent).toBe('Some body text');
    });
});
