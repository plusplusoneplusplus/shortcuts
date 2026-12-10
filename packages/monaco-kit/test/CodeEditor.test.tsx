/**
 * CodeEditor host seams: theme passthrough, the marker owner, the overlay slot
 * and `onModelMount`. Monaco cannot run under jsdom, so `@monaco-editor/react`
 * is a fake that mounts a stub editor.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { CodeEditor, MARKER_OWNER } from '../src/index';

const stub = vi.hoisted(() => ({
    model: { id: 'model-1' },
    setModelMarkers: vi.fn(),
    lastProps: null as null | Record<string, unknown>,
    mounted: false,
    editor: {
        getModel: vi.fn(),
        createDecorationsCollection: vi.fn(() => ({ set: vi.fn(), clear: vi.fn() })),
        revealLineInCenter: vi.fn(),
        setPosition: vi.fn(),
        setSelection: vi.fn(),
        addAction: vi.fn(() => ({ dispose: vi.fn() })),
        layout: vi.fn(),
    },
}));

vi.mock('@monaco-editor/react', () => ({
    default: (props: Record<string, any>) => {
        stub.lastProps = props;
        if (!stub.mounted) {
            stub.mounted = true;
            queueMicrotask(() => props.onMount?.(stub.editor, {
                editor: { setModelMarkers: stub.setModelMarkers },
                KeyMod: { CtrlCmd: 1 },
                KeyCode: { KeyS: 2 },
            }));
        }
        return <div data-testid="fake-monaco" />;
    },
}));

const marker = { severity: 8, message: 'boom', startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 };

async function flushMount() {
    await act(async () => { await Promise.resolve(); });
}

const OriginalResizeObserver = globalThis.ResizeObserver;
beforeAll(() => {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver;
});
afterAll(() => { globalThis.ResizeObserver = OriginalResizeObserver; });

beforeEach(() => {
    vi.clearAllMocks();
    stub.mounted = false;
    stub.lastProps = null;
    stub.editor.getModel.mockReturnValue(stub.model);
});

describe('CodeEditor', () => {
    it('defaults to the vs theme and the package marker owner', async () => {
        const { unmount } = render(<CodeEditor value="a" language="python" markers={[marker]} />);
        await flushMount();

        expect(stub.lastProps?.theme).toBe('vs');
        expect(stub.setModelMarkers).toHaveBeenCalledWith(stub.model, MARKER_OWNER, [marker]);
        unmount();
        expect(stub.setModelMarkers).toHaveBeenLastCalledWith(stub.model, MARKER_OWNER, []);
    });

    it('publishes and clears markers under a host-supplied owner', async () => {
        const { unmount } = render(
            <CodeEditor value="a" language="python" theme="vs-dark" markerOwner="host" markers={[marker]} />,
        );
        await flushMount();

        expect(stub.lastProps?.theme).toBe('vs-dark');
        expect(stub.setModelMarkers).toHaveBeenCalledWith(stub.model, 'host', [marker]);
        unmount();
        expect(stub.setModelMarkers).toHaveBeenLastCalledWith(stub.model, 'host', []);
    });

    it('leaves markers alone when the host passes none', async () => {
        const { unmount } = render(<CodeEditor value="a" language="python" />);
        await flushMount();
        unmount();

        expect(stub.setModelMarkers).not.toHaveBeenCalled();
    });

    it('renders the overlay with null before mount and the editor after', async () => {
        const overlay = vi.fn((editor: unknown) => <span data-testid="overlay">{editor ? 'ready' : 'pending'}</span>);
        render(<CodeEditor value="a" language={null} overlay={overlay} />);
        expect(overlay).toHaveBeenCalledWith(null);

        await flushMount();
        expect(overlay).toHaveBeenLastCalledWith(stub.editor);
        expect(screen.getByTestId('overlay').textContent).toBe('ready');
        expect(stub.lastProps?.language).toBe('plaintext');
    });

    it('hands the model to onModelMount and runs its cleanup on unmount', async () => {
        const cleanup = vi.fn();
        const onModelMount = vi.fn(() => cleanup);
        const { unmount } = render(<CodeEditor value="a" language="python" onModelMount={onModelMount} />);
        await flushMount();

        expect(onModelMount).toHaveBeenCalledTimes(1);
        expect(onModelMount).toHaveBeenCalledWith(expect.objectContaining({ editor: stub.editor, model: stub.model }));
        unmount();
        expect(cleanup).toHaveBeenCalledTimes(1);
    });
});
