// @vitest-environment jsdom
/**
 * AC-03 of preserve-explorer-state: PreviewPane surfaces its unsaved-edits state
 * through the `onDirtyChange` callback so the workspace-switch guard can prompt
 * before the buffer is discarded. Verifies the callback fires true on edit, false
 * on save, and false on unmount.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { PreviewPane } from '../../../../src/react/features/repo-detail/explorer/PreviewPane';

const mockExplorerApi = vi.hoisted(() => ({
    readBlob: vi.fn(),
    writeBlob: vi.fn(),
    readTrustedBlob: vi.fn(),
}));

vi.mock('../../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: mockExplorerApi,
}));

// Keep Monaco out of the graph — a textarea stub stands in for the editor.
vi.mock('../../../../src/react/features/repo-detail/explorer/MonacoFileEditor', () => ({
    MonacoFileEditor: ({ value, onChange, onSave }: any) => (
        <div data-testid="mock-monaco-editor">
            <textarea data-testid="mock-monaco-textarea" value={value} onChange={e => onChange(e.target.value)} />
            {onSave && <button data-testid="mock-monaco-save" onClick={onSave}>Save</button>}
        </div>
    ),
    getMonacoLanguage: () => 'plaintext',
}));

describe('PreviewPane — onDirtyChange (AC-03)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('reports dirty on edit and clean again on save', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({ content: 'hello', encoding: 'utf-8', mimeType: 'text/plain' });
        mockExplorerApi.writeBlob.mockResolvedValue({});
        const onDirtyChange = vi.fn();

        render(<PreviewPane repoId="ws-1" filePath="a.ts" fileName="a.ts" onDirtyChange={onDirtyChange} />);
        await waitFor(() => expect(screen.getByTestId('mock-monaco-textarea')).toBeInTheDocument());

        // Initial report is clean.
        expect(onDirtyChange).toHaveBeenLastCalledWith(false);

        act(() => {
            fireEvent.change(screen.getByTestId('mock-monaco-textarea'), { target: { value: 'hello world' } });
        });
        expect(onDirtyChange).toHaveBeenLastCalledWith(true);

        await act(async () => {
            fireEvent.click(screen.getByTestId('mock-monaco-save'));
        });
        await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    });

    it('reports clean on unmount so a torn-down preview never leaves a stale dirty flag', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({ content: 'hello', encoding: 'utf-8', mimeType: 'text/plain' });
        const onDirtyChange = vi.fn();

        const view = render(<PreviewPane repoId="ws-1" filePath="a.ts" fileName="a.ts" onDirtyChange={onDirtyChange} />);
        await waitFor(() => expect(screen.getByTestId('mock-monaco-textarea')).toBeInTheDocument());

        act(() => {
            fireEvent.change(screen.getByTestId('mock-monaco-textarea'), { target: { value: 'dirty' } });
        });
        expect(onDirtyChange).toHaveBeenLastCalledWith(true);

        onDirtyChange.mockClear();
        act(() => { view.unmount(); });
        expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    });

    it('sends the revision read, then the revision returned by the first save', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({ content: 'one', encoding: 'utf-8', mimeType: 'text/plain', revision: 'r1' });
        mockExplorerApi.writeBlob.mockResolvedValueOnce({ revision: 'r2' }).mockResolvedValueOnce({ revision: 'r3' });
        render(<PreviewPane repoId="ws-1" routingRef="owner" filePath="a.ts" fileName="a.ts" />);
        const editor = await screen.findByTestId('mock-monaco-textarea');
        fireEvent.change(editor, { target: { value: 'two' } });
        await act(async () => { fireEvent.click(screen.getByTestId('mock-monaco-save')); });
        expect(mockExplorerApi.writeBlob).toHaveBeenLastCalledWith('ws-1', 'a.ts', 'two', 'owner', 'r1');
        fireEvent.change(editor, { target: { value: 'three' } });
        await act(async () => { fireEvent.click(screen.getByTestId('mock-monaco-save')); });
        expect(mockExplorerApi.writeBlob).toHaveBeenLastCalledWith('ws-1', 'a.ts', 'three', 'owner', 'r2');
        expect(screen.queryByTestId('dirty-indicator')).toBeNull();
    });

    it('keeps refused edits visible, previews disk without rebasing, and only overwrites on request', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({ content: 'one', encoding: 'utf-8', mimeType: 'text/plain', revision: 'r1' });
        mockExplorerApi.writeBlob.mockRejectedValue(Object.assign(new Error('changed'), { code: 'Aborted', status: 409 }));
        const onDirtyChange = vi.fn();
        render(<PreviewPane repoId="ws-1" filePath="a.ts" fileName="a.ts" onDirtyChange={onDirtyChange} />);
        const editor = await screen.findByTestId('mock-monaco-textarea');
        fireEvent.change(editor, { target: { value: 'my edits' } });
        await act(async () => { fireEvent.click(screen.getByTestId('mock-monaco-save')); });
        expect(editor).toHaveValue('my edits');
        expect(onDirtyChange).toHaveBeenLastCalledWith(true);
        expect(screen.getByTestId('file-save-conflict')).toHaveTextContent('changed on disk');
        mockExplorerApi.readBlob.mockResolvedValue({ content: 'agent edits', encoding: 'utf-8', mimeType: 'text/plain', revision: 'r2' });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'See disk version' })); });
        expect(screen.getByTestId('file-save-disk-version')).toHaveTextContent('agent edits');
        expect(editor).toHaveValue('my edits');
        await act(async () => { fireEvent.click(screen.getByTestId('mock-monaco-save')); });
        expect(mockExplorerApi.writeBlob).toHaveBeenLastCalledWith('ws-1', 'a.ts', 'my edits', undefined, 'r1');
        mockExplorerApi.writeBlob.mockResolvedValue({ revision: 'r3' });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save over disk version' })); });
        expect(mockExplorerApi.writeBlob).toHaveBeenLastCalledWith('ws-1', 'a.ts', 'my edits', undefined, '');
        expect(screen.queryByTestId('file-save-conflict')).toBeNull();
        expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    });

    it('reloads a refused save only after the person chooses to discard edits', async () => {
        mockExplorerApi.readBlob.mockResolvedValue({ content: 'one', encoding: 'utf-8', mimeType: 'text/plain', revision: 'r1' });
        mockExplorerApi.writeBlob.mockRejectedValueOnce(Object.assign(new Error('changed'), { code: 'Aborted' }));
        render(<PreviewPane repoId="ws-1" filePath="a.ts" fileName="a.ts" />);
        const editor = await screen.findByTestId('mock-monaco-textarea');
        fireEvent.change(editor, { target: { value: 'my edits' } });
        await act(async () => { fireEvent.click(screen.getByTestId('mock-monaco-save')); });
        mockExplorerApi.readBlob.mockResolvedValue({ content: 'agent edits', encoding: 'utf-8', mimeType: 'text/plain', revision: 'r2' });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reload and discard my edits' })); });
        expect(editor).toHaveValue('agent edits');
        expect(screen.queryByTestId('dirty-indicator')).toBeNull();
        expect(screen.queryByTestId('file-save-conflict')).toBeNull();
    });
});
