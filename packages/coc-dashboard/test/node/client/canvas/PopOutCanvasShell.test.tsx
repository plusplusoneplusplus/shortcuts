/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { emitServerChange } from '../../../helpers/server-changes';

const mocks = vi.hoisted(() => ({
    canvasProps: null as any,
}));

// CanvasPanel is heavy (network + Monaco); capture the props it receives.
vi.mock('../../../../src/react/features/canvas/CanvasPanel', () => ({
    CanvasPanel: (props: any) => {
        mocks.canvasProps = props;
        return (
            <div
                data-testid="mock-canvas-panel"
                data-workspace={props.workspaceId}
                data-canvas={props.canvasId}
                data-revision={props.liveEvent?.revision ?? 'none'}
                data-reload={props.reloadNonce ?? 0}
                data-has-popout={props.onPopOut ? 'yes' : 'no'}
            />
        );
    },
}));

// The owning server's client (its change signals come from the server-changes fake).
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ options: {} }),
}));

// Provider passthroughs to avoid real network/context wiring.
vi.mock('../../../../src/react/contexts/AppContext', () => ({
    AppProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../../../src/react/contexts/QueueContext', () => ({
    QueueProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../../../src/react/layout/ThemeProvider', () => ({
    ThemeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../../../src/react/contexts/ToastContext', () => ({
    ToastProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../../../src/react/ui', () => ({
    useToast: () => ({ toasts: [], addToast: vi.fn(), removeToast: vi.fn() }),
    ToastContainer: () => null,
}));
vi.mock('../../../../src/react/utils/config', () => ({
    getHostname: () => 'localhost',
}));

import { PopOutCanvasShell, parsePopOutCanvasRoute } from '../../../../src/react/layout/PopOutCanvasShell';

describe('parsePopOutCanvasRoute', () => {
    it('parses workspace and canvasId from the pop-out URL', () => {
        expect(parsePopOutCanvasRoute('#popout/canvas', '?workspace=ws-1&canvasId=doc-1')).toEqual({
            wsId: 'ws-1',
            canvasId: 'doc-1',
        });
    });

    it('returns null for a non-canvas hash or missing params', () => {
        expect(parsePopOutCanvasRoute('#popout/markdown', '?workspace=ws-1&canvasId=doc-1')).toBeNull();
        expect(parsePopOutCanvasRoute('#popout/canvas', '?workspace=ws-1')).toBeNull();
        expect(parsePopOutCanvasRoute('#popout/canvas', '?canvasId=doc-1')).toBeNull();
    });
});

describe('PopOutCanvasShell', () => {
    beforeEach(() => {
        mocks.canvasProps = null;
    });

    it('renders the canvas for a valid URL and re-reads it when the server signals a change of it', () => {
        window.history.replaceState({}, '', '/?workspace=ws-1&canvasId=doc-1#popout/canvas');

        render(<PopOutCanvasShell />);

        const panel = screen.getByTestId('mock-canvas-panel');
        expect(panel.getAttribute('data-workspace')).toBe('ws-1');
        expect(panel.getAttribute('data-canvas')).toBe('doc-1');
        // The pop-out window itself does not offer a nested pop-out button.
        expect(panel.getAttribute('data-has-popout')).toBe('no');
        expect(panel.getAttribute('data-revision')).toBe('none');
        expect(panel.getAttribute('data-reload')).toBe('0');

        // A change of this canvas re-reads it.
        act(() => { emitServerChange('canvases', ['ws-1'], ['doc-1']); });
        expect(screen.getByTestId('mock-canvas-panel').getAttribute('data-reload')).toBe('1');

        // A change of a different canvas is ignored.
        act(() => { emitServerChange('canvases', ['ws-1'], ['other']); });
        expect(screen.getByTestId('mock-canvas-panel').getAttribute('data-reload')).toBe('1');
        expect(screen.getByTestId('mock-canvas-panel').getAttribute('data-revision')).toBe('none');
    });

    it('shows an error for an invalid pop-out URL', () => {
        window.history.replaceState({}, '', '/?workspace=ws-1#popout/canvas');

        render(<PopOutCanvasShell />);

        expect(screen.queryByTestId('mock-canvas-panel')).toBeNull();
        expect(screen.getByText('Invalid canvas pop-out URL.')).toBeTruthy();
    });
});
