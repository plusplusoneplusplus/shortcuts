// @vitest-environment jsdom
/**
 * AC-03: a definition in another file opens in the surface the user was in.
 *
 * The pane is the piece that knows which workspace it shows and which model is
 * its own, so this suite runs the real pane, the real document store and the
 * real navigation registry, and drives the opener the way Monaco would. What is
 * pinned is the handoff: the pane hands its surface a repo-relative path and a
 * one-based position, and refuses a target it has no business opening.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor, act, fireEvent, screen } from '@testing-library/react';
import { PreviewPane } from '../../../../src/react/features/repo-detail/explorer/PreviewPane';
import { TRUSTED_PATH_PREFIX } from '../../../../src/react/features/repo-detail/explorer/ExactOpen';
import {
    browserDocumentUri,
    resetLanguageDocumentStoresForTests,
} from '../../../../src/react/features/language-servers/documentStore';
import {
    installLanguageEditorOpener,
    resetEditorNavigationForTests,
} from '../../../../src/react/features/language-servers/editorNavigation';
import { FakeClient, readyState } from '../../language-servers/fakeLanguageTransport';

const mockExplorerApi = vi.hoisted(() => ({
    readBlob: vi.fn(),
    writeBlob: vi.fn(),
    readTrustedBlob: vi.fn(),
}));

const transport = vi.hoisted(() => ({ client: null as any }));

vi.mock('../../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: mockExplorerApi,
}));

vi.mock('../../../../src/react/features/language-servers/languageServerClient', () => ({
    getLanguageServerClient: () => transport.client.asClient(),
}));

// jsdom cannot run Monaco, so the editor stub does the one thing this suite
// needs: hand the host a model, and take the registration down on unmount.
const monacoStub = vi.hoisted(() => ({
    editor: {
        updateOptions: vi.fn(),
        createDecorationsCollection: () => ({ clear: () => undefined, set: () => [] }),
        getSelection: () => ({
            selectionStartLineNumber: 3,
            selectionStartColumn: 5,
            positionLineNumber: 3,
            positionColumn: 5,
        }),
        setSelection: vi.fn(),
        revealRangeInCenterIfOutsideViewport: vi.fn(),
        getLayoutInfo: () => ({ height: 400 }),
        onDidLayoutChange: () => ({ dispose: () => undefined }),
        onDidChangeCursorSelection: () => ({ dispose: () => undefined }),
        onDidChangeModelContent: () => ({ dispose: () => undefined }),
        onDidScrollChange: () => ({ dispose: () => undefined }),
        onKeyDown: () => ({ dispose: () => undefined }),
        onKeyUp: () => ({ dispose: () => undefined }),
        onMouseLeave: () => ({ dispose: () => undefined }),
        onMouseMove: () => ({ dispose: () => undefined }),
    },
    namespace: {
        languages: {
            registerHoverProvider: () => ({ dispose: () => undefined }),
            registerDefinitionProvider: () => ({ dispose: () => undefined }),
            registerReferenceProvider: () => ({ dispose: () => undefined }),
            registerCompletionItemProvider: () => ({ dispose: () => undefined }),
            registerSignatureHelpProvider: () => ({ dispose: () => undefined }),
            register: () => undefined,
            setLanguageConfiguration: () => undefined,
            setMonarchTokensProvider: () => undefined,
        },
        Uri: { parse: (value: string) => ({ toString: () => value }) },
        editor: {
            setModelLanguage: () => undefined,
            setModelMarkers: () => undefined,
        },
    },
    /** One model per mounted pane, so two surfaces are tellable apart. */
    models: [] as any[],
    /** Re-runs the latest mount, as a queued handler change would. */
    lastMount: null as null | (() => (() => void) | void),
    nextModel: (path: string) => ({
        uri: { toString: () => `coc-file://ws-1/${path}` },
        getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 }),
        getLanguageId: () => 'plaintext',
    }),
}));

vi.mock('../../../../src/react/features/repo-detail/explorer/MonacoFileEditor', async importOriginal => {
    const actual = await importOriginal<typeof import('../../../../src/react/features/repo-detail/explorer/MonacoFileEditor')>();
    const { useEffect, useMemo } = await import('react');
    return {
        ...actual,
        MonacoFileEditor: ({ value, onModelMount, revealLine, revealColumn }: any) => {
            const model = useMemo(() => {
                const created = monacoStub.nextModel('src/a.ts');
                monacoStub.models.push(created);
                return created;
            }, []);
            useEffect(() => {
                if (!onModelMount) return;
                monacoStub.lastMount = () => onModelMount({ editor: monacoStub.editor, monaco: monacoStub.namespace, model });
                const cleanup = onModelMount({ editor: monacoStub.editor, monaco: monacoStub.namespace, model });
                return () => { cleanup?.(); };
            }, [onModelMount, model]);
            return (
                <textarea
                    data-testid="mock-monaco-textarea"
                    data-reveal={`${revealLine ?? ''}:${revealColumn ?? ''}`}
                    value={value}
                    readOnly
                />
            );
        },
        getMonacoLanguage: () => 'plaintext',
    };
});

/**
 * Wait for the raw editor and for its model mount. The textarea is in the DOM
 * as soon as React commits, but the mount is a passive effect that React may
 * still be holding when the wait resolves on a busy runner. A mode switch
 * before it lands has no editor view to remember.
 */
async function rawEditorMounted() {
    const editor = await screen.findByTestId('mock-monaco-textarea');
    await waitFor(() => expect(monacoStub.lastMount).not.toBeNull());
    return editor;
}

/** The opener Monaco would hold, captured so a test can drive a navigation. */
function installOpener() {
    let opener: any = null;
    installLanguageEditorOpener({
        editor: {
            registerEditorOpener: (registered: any) => {
                opener = registered;
                return { dispose: () => undefined };
            },
        },
    } as never);
    return (model: object, uri: string, selection?: Record<string, number>) =>
        opener.openCodeEditor({ getModel: () => model }, { toString: () => uri }, selection);
}

async function attachmentFor(path: string) {
    await waitFor(() => expect(transport.client.attachments.has(path)).toBe(true));
    return transport.client.get(path);
}

/** Render a pane and wait until its model has claimed its navigations. */
async function renderPane(props: Partial<Parameters<typeof PreviewPane>[0]> = {}) {
    const utils = render(
        <PreviewPane repoId="ws-1" filePath="src/a.ts" fileName="a.ts" {...props} />,
    );
    const path = (props.filePath as string | undefined) ?? 'src/a.ts';
    if (!path.startsWith(TRUSTED_PATH_PREFIX)) {
        const attachment = await attachmentFor(path);
        act(() => { attachment.attach({ state: readyState({ definitionProvider: true }) }); });
    }
    await waitFor(() => expect(monacoStub.models.length).toBeGreaterThan(0));
    return { ...utils, model: monacoStub.models[monacoStub.models.length - 1] };
}

beforeEach(() => {
    vi.clearAllMocks();
    resetLanguageDocumentStoresForTests();
    resetEditorNavigationForTests();
    monacoStub.models.length = 0;
    monacoStub.lastMount = null;
    transport.client = new FakeClient();
    mockExplorerApi.readBlob.mockResolvedValue({ content: 'const a = 1;', encoding: 'utf-8', mimeType: 'text/plain' });
    mockExplorerApi.readTrustedBlob.mockResolvedValue({ content: 'const a = 1;', encoding: 'utf-8', mimeType: 'text/plain' });
    mockExplorerApi.writeBlob.mockResolvedValue(undefined);
});

afterEach(() => {
    resetLanguageDocumentStoresForTests();
    resetEditorNavigationForTests();
});

describe('PreviewPane — surface-aware navigation (AC-03)', () => {
    it('restores a rendered tab history destination after reopening the raw editor', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({
            content: '# One\nTwo\nThree', encoding: 'utf-8', mimeType: 'text/plain',
        });
        const onNavigationMount = vi.fn();
        render(<PreviewPane repoId="ws-1" filePath="README.md" fileName="README.md"
            markdownPreview onNavigationMount={onNavigationMount} />);
        await screen.findByTestId('preview-markdown');
        await waitFor(() => expect(onNavigationMount).toHaveBeenCalledWith(
            expect.objectContaining({ restore: expect.any(Function) }),
        ));
        const renderedController = onNavigationMount.mock.calls.find(([controller]) => controller !== null)?.[0];
        expect(renderedController).toBeDefined();
        const target = {
            selection: {
                selectionStartLineNumber: 3, selectionStartColumn: 2,
                positionLineNumber: 3, positionColumn: 2,
            },
        };
        act(() => renderedController.restore(target));
        await screen.findByTestId('mock-monaco-textarea');
        await waitFor(() => expect(monacoStub.editor.setSelection).toHaveBeenCalledWith(target.selection));
        expect(monacoStub.editor.revealRangeInCenterIfOutsideViewport).toHaveBeenCalled();
    });

    it('restores the cursor on a manual mode round trip', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({
            content: '# One\nTwo\nThree', encoding: 'utf-8', mimeType: 'text/plain',
        });
        render(<PreviewPane repoId="ws-1" filePath="README.md" fileName="README.md"
            markdownPreview revealLine={3} />);
        await rawEditorMounted();
        fireEvent.click(screen.getByRole('button', { name: 'Rendered' }));
        await screen.findByTestId('preview-markdown');
        fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
        await screen.findByTestId('mock-monaco-textarea');
        await waitFor(() => expect(monacoStub.editor.setSelection).toHaveBeenCalledWith({
            selectionStartLineNumber: 3, selectionStartColumn: 5,
            positionLineNumber: 3, positionColumn: 5,
        }));
        expect(monacoStub.editor.revealRangeInCenterIfOutsideViewport).toHaveBeenCalled();
    });

    it('lets a new line jump override the remembered raw selection', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({
            content: '# One\nTwo\nThree', encoding: 'utf-8', mimeType: 'text/plain',
        });
        const pane = (line: number, nonce: number) => (
            <PreviewPane repoId="ws-1" filePath="README.md" fileName="README.md"
                markdownPreview revealLine={line} revealColumn={4} revealNonce={nonce} />
        );
        const { rerender } = render(pane(2, 1));
        await rawEditorMounted();
        fireEvent.click(screen.getByRole('button', { name: 'Rendered' }));
        await screen.findByTestId('preview-markdown');
        rerender(pane(3, 2));
        const editor = await screen.findByTestId('mock-monaco-textarea');
        expect(editor).toHaveAttribute('data-reveal', '3:4');
        expect(monacoStub.editor.setSelection).not.toHaveBeenCalled();
    });

    it('keeps the raw selection when a queued model mount flushes while leaving raw', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({
            content: '# One\nTwo\nThree', encoding: 'utf-8', mimeType: 'text/plain',
        });
        render(<PreviewPane repoId="ws-1" filePath="README.md" fileName="README.md"
            markdownPreview revealLine={3} />);
        await rawEditorMounted();
        const queuedMount = monacoStub.lastMount!;
        fireEvent.click(screen.getByRole('button', { name: 'Rendered' }));
        await screen.findByTestId('preview-markdown');
        // A handler change committed just before the click re-runs the mount
        // on the editor being left; it must not spend the saved raw state.
        act(() => { (queuedMount() as (() => void) | undefined)?.(); });
        expect(monacoStub.editor.setSelection).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
        await screen.findByTestId('mock-monaco-textarea');
        await waitFor(() => expect(monacoStub.editor.setSelection).toHaveBeenCalledWith({
            selectionStartLineNumber: 3, selectionStartColumn: 5,
            positionLineNumber: 3, positionColumn: 5,
        }));
    });

    it('hands its surface the target path and one-based position', async () => {
        const open = installOpener();
        const onNavigate = vi.fn();
        const { model } = await renderPane({ onNavigate });

        const handled = await open(model, browserDocumentUri('ws-1', 'src/nested dir/types.ts'), {
            startLineNumber: 12, startColumn: 17, endLineNumber: 12, endColumn: 25,
        });

        expect(handled).toBe(true);
        expect(onNavigate).toHaveBeenCalledWith({
            path: 'src/nested dir/types.ts',
            name: 'types.ts',
            line: 12,
            column: 17,
        });
    });

    it('captures the exact source before handing off a cross-file jump', async () => {
        const open = installOpener();
        const calls: string[] = [];
        const onNavigationLocation = vi.fn(() => calls.push('source'));
        const onNavigate = vi.fn(() => calls.push('target'));
        const { model } = await renderPane({ onNavigate, onNavigationLocation });
        onNavigationLocation.mockClear();
        calls.length = 0;

        await open(model, browserDocumentUri('ws-1', 'src/types.ts'), {
            startLineNumber: 12, startColumn: 17,
        });

        expect(calls).toEqual(['source', 'target']);
        expect(onNavigationLocation).toHaveBeenCalledWith({
            selection: {
                selectionStartLineNumber: 3,
                selectionStartColumn: 5,
                positionLineNumber: 3,
                positionColumn: 5,
            },
        }, 'jump');
    });

    it('lands at the top of the target when the server named no position', async () => {
        const open = installOpener();
        const onNavigate = vi.fn();
        const { model } = await renderPane({ onNavigate });

        await open(model, browserDocumentUri('ws-1', 'src/types.ts'));

        expect(onNavigate).toHaveBeenCalledWith({
            path: 'src/types.ts', name: 'types.ts', line: 1, column: 1,
        });
    });

    it('refuses a target in another workspace', async () => {
        const open = installOpener();
        const onNavigate = vi.fn();
        const { model } = await renderPane({ onNavigate });

        // Opening this would read the wrong repo's file on the wrong host.
        const handled = await open(model, browserDocumentUri('ws-2', 'src/types.ts'));

        expect(handled).toBe(false);
        expect(onNavigate).not.toHaveBeenCalled();
    });

    it('declines a cross-file jump when its host wires no navigation', async () => {
        const open = installOpener();
        const { model } = await renderPane();

        expect(await open(model, browserDocumentUri('ws-1', 'src/types.ts'))).toBe(false);
    });

    it('claims nothing for a blob that is not a live repo document', async () => {
        const open = installOpener();
        const onNavigate = vi.fn();
        render(
            <PreviewPane
                repoId="ws-1"
                filePath={`${TRUSTED_PATH_PREFIX}/etc/hosts`}
                fileName="hosts"
                onNavigate={onNavigate}
            />,
        );
        await waitFor(() => expect(mockExplorerApi.readTrustedBlob).toHaveBeenCalled());
        await act(async () => { await Promise.resolve(); });

        // The stub editor still made a model; without a live document behind it
        // the pane must not have claimed its navigations.
        const model = monacoStub.models[monacoStub.models.length - 1];
        expect(await open(model, browserDocumentUri('ws-1', 'src/types.ts'))).toBe(false);
        expect(onNavigate).not.toHaveBeenCalled();
    });

    it('routes to the surface the jump started in, not the one that mounted last', async () => {
        const open = installOpener();
        const explorerNavigate = vi.fn();
        const panelNavigate = vi.fn();
        const explorer = await renderPane({ onNavigate: explorerNavigate });
        const panel = await renderPane({ onNavigate: panelNavigate });
        expect(explorer.model).not.toBe(panel.model);

        await open(explorer.model, browserDocumentUri('ws-1', 'src/types.ts'), {
            lineNumber: 4, column: 2,
        });

        expect(explorerNavigate).toHaveBeenCalledWith({
            path: 'src/types.ts', name: 'types.ts', line: 4, column: 2,
        });
        expect(panelNavigate).not.toHaveBeenCalled();
    });

    it('stops answering once the pane is gone', async () => {
        const open = installOpener();
        const onNavigate = vi.fn();
        const { model, unmount } = await renderPane({ onNavigate });

        await act(async () => { unmount(); });

        expect(await open(model, browserDocumentUri('ws-1', 'src/types.ts'))).toBe(false);
        expect(onNavigate).not.toHaveBeenCalled();
    });

    it('passes the reveal position down to the editor', async () => {
        const { getByTestId } = await renderPane({ revealLine: 12, revealColumn: 17 });

        expect(getByTestId('mock-monaco-textarea').getAttribute('data-reveal')).toBe('12:17');
    });

    it('labels a destination opened from the repository symbol index', async () => {
        const { getByTestId } = await renderPane({ symbolCandidate: true });

        expect(getByTestId('symbol-candidate-badge')).toHaveTextContent('Symbol candidate');
        expect(getByTestId('symbol-candidate-badge')).toHaveAttribute(
            'title',
            'This file was opened from a repository symbol candidate that clangd did not confirm.',
        );
    });

    it('hands an external definition to its surface as a capability, not a path', async () => {
        const open = installOpener();
        const onNavigate = vi.fn();
        const onNavigateExternal = vi.fn();
        const { model } = await renderPane({ onNavigate, onNavigateExternal });

        const handled = await open(model, 'coc-lsp-external://cap-1/string_view', {
            startLineNumber: 42, startColumn: 7,
        });

        expect(handled).toBe(true);
        expect(onNavigateExternal).toHaveBeenCalledWith({
            resourceId: 'cap-1', name: 'string_view', line: 42, column: 7,
        });
        expect(onNavigate).not.toHaveBeenCalled();
    });

    it('captures the source location before handing off an external jump', async () => {
        const open = installOpener();
        const calls: string[] = [];
        const onNavigationLocation = vi.fn(() => calls.push('source'));
        const onNavigateExternal = vi.fn(() => calls.push('target'));
        const { model } = await renderPane({ onNavigateExternal, onNavigationLocation });
        calls.length = 0;

        await open(model, 'coc-lsp-external://cap-1/string_view', { startLineNumber: 42, startColumn: 7 });

        expect(calls).toEqual(['source', 'target']);
    });

    it('declines an external definition when its host wires no external handler', async () => {
        const open = installOpener();
        const onNavigate = vi.fn();
        const { model } = await renderPane({ onNavigate });

        expect(await open(model, 'coc-lsp-external://cap-1/string_view')).toBe(false);
        expect(onNavigate).not.toHaveBeenCalled();
    });
});
