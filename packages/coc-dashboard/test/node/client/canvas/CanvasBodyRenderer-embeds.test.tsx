/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CocClient } from '../../../../src/react/api/coc-client';
import { recordDoc, recordRequest, recordsClient, type RecordFields } from '../../../helpers/canvas-rpc';

const mocks = vi.hoisted(() => {
    const fake = () => ({ getFile: vi.fn(), runCanvas: vi.fn(), updateFile: vi.fn() });
    return { local: fake(), remote: fake() };
});
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => recordsClient(mocks.local),
    getCocClientFor: () => recordsClient(mocks.remote),
}));
vi.mock('../../../../src/react/features/repo-detail/explorer/MonacoFileEditor', () => ({
    MonacoFileEditor: () => null,
}));
vi.mock('@excalidraw/excalidraw', () => ({ Excalidraw: () => null }));
vi.mock('../../../../src/react/hooks/ui/useMermaid', () => ({ useMermaid: () => {} }));

import { CanvasBodyRenderer } from '../../../../src/react/features/canvas/components/CanvasBodyRenderer';
import { canvasKind } from '../../../../src/react/features/canvas/canvas-panel-model';
import { WorkspaceOwnerContext } from '../../../../src/react/repos/workspaceOwnerContext';

function document(content: string, id = 'report'): RecordFields & { workspaceId: string; content: string } {
    return {
        id, workspaceId: 'ws-owner', title: 'Report', type: 'markdown', content,
        revision: 1, lastEditor: 'ai', createdAt: '', updatedAt: '',
    };
}
const chart: RecordFields = {
    ...document(''), id: 'chart-1', title: 'Saved chart', type: 'kusto',
    content: JSON.stringify({
        query: 'Events | summarize Count=count() by State',
        clusterUrl: 'https://help.kusto.windows.net', database: 'Samples',
        columns: [{ name: 'State', type: 'string' }, { name: 'Count', type: 'long' }],
        rows: [['Texas', 10]], truncated: false,
        chartConfig: { type: 'bar', x: 'State', y: ['Count'] },
    }),
};
function body(content: string, mode: 'preview' | 'edit' = 'preview') {
    const fields = document(content);
    const canvas = recordDoc(fields);
    return <CanvasBodyRenderer
        workspaceId={fields.workspaceId} canvasId={fields.id} canvas={canvas} kind={canvasKind(canvas, content)}
        loading={false} loadError={null} viewingVersion={null} viewingRevision={1}
        displayedContent={content} draft={content} mode={mode}
        onDraftChange={() => {}} onCanvasSaved={() => {}} onSelectionChange={() => {}}
        onImageMenu={() => {}} notify={() => {}}
    />;
}
beforeEach(() => {
    vi.clearAllMocks();
    mocks.local.getFile.mockResolvedValue(chart);
    mocks.remote.getFile.mockResolvedValue(chart);
});
afterEach(cleanup);

it.each(['canvas://chart-1', '[Chart](canvas://chart-1)', '**canvas://chart-1**.'])('renders %s through the real Markdown canvas preview without a transcript', async marker => {
    render(body(`# Report\n\n${marker}`));
    await screen.findByTestId('canvas-embed-kusto');
    expect(mocks.local.getFile).toHaveBeenCalledExactlyOnceWith(recordRequest('ws-owner', 'chart-1'));
    expect(screen.getByTestId('kusto-chart-view')).toBeInTheDocument();
    expect(screen.getByTestId('kusto-chart')).toBeInTheDocument();
    expect(screen.getByTestId('kusto-connection-header').parentElement).toBe(screen.getByTestId('canvas-embed-kusto-connection-slot'));
    expect(screen.getByTestId('kusto-chart-view').closest('.h-\\[420px\\]')).toHaveClass('overflow-hidden');
    fireEvent.click(screen.getByTestId('canvas-embed-kusto-toggle'));
    expect(screen.getByTestId('canvas-embed-body')).not.toBeVisible();
    fireEvent.click(screen.getByTestId('canvas-embed-kusto-toggle'));
    expect(screen.getByTestId('canvas-embed-body')).toBeVisible();
    expect(mocks.local.runCanvas).not.toHaveBeenCalled();
    expect(mocks.local.updateFile).not.toHaveBeenCalled();
});

it('keeps inline/fenced examples, attributes, invalid IDs and edit text literal', () => {
    const content = '`canvas://chart-1`\n\n```text\ncanvas://chart-1\n```\n\ncanvas://invalid_id\n\ncanvas://' + 'a'.repeat(129)
        + '\n\n[Example](https://example.com "canvas://chart-1")';
    const { container, rerender } = render(body(content));
    expect(container.querySelectorAll('.md-canvas-embed')).toHaveLength(0);
    expect(container.querySelectorAll('code')).toHaveLength(2);
    expect(mocks.local.getFile).not.toHaveBeenCalled();
    rerender(body('canvas://chart-1', 'edit'));
    expect(screen.getByTestId('canvas-panel-editor')).toHaveValue('canvas://chart-1');
    expect(mocks.local.getFile).not.toHaveBeenCalled();
});

it('uses the explicit remote owner even when the same workspace exists locally', async () => {
    render(<WorkspaceOwnerContext.Provider value={{
        workspaceId: 'ws-owner', selectionId: 'remote:ws-owner', baseUrl: 'https://owner.example',
        client: recordsClient(mocks.remote) as unknown as CocClient,
    }}>{body('canvas://chart-1')}</WorkspaceOwnerContext.Provider>);
    await screen.findByTestId('canvas-embed-kusto');
    expect(mocks.remote.getFile).toHaveBeenCalledExactlyOnceWith(recordRequest('ws-owner', 'chart-1'));
    expect(mocks.local.getFile).not.toHaveBeenCalled();
    expect(mocks.remote.runCanvas).not.toHaveBeenCalled();
    mocks.remote.runCanvas.mockResolvedValue({ ...chart, revision: 2, content: JSON.stringify({
        ...JSON.parse(chart.content!), query: 'print Count=42', rows: [['Updated', 42]],
    }) });
    fireEvent.change(screen.getByTestId('kusto-query'), { target: { value: 'print Count=42' } });
    // Compact inline views portal connection inputs into the embed header.
    fireEvent.change(screen.getByTestId('kusto-database'), { target: { value: 'Other' } });
    fireEvent.click(screen.getByTestId('kusto-run'));
    await waitFor(() => expect(mocks.remote.runCanvas).toHaveBeenCalledExactlyOnceWith(recordRequest('ws-owner', 'chart-1', { kusto: {
        query: 'print Count=42', clusterUrl: 'https://help.kusto.windows.net', database: 'Other',
    } })));
    fireEvent.click(screen.getByTestId('kusto-view-table'));
    await screen.findByText('Updated');
    expect(mocks.local.runCanvas).not.toHaveBeenCalled();
    expect(mocks.remote.updateFile).not.toHaveBeenCalled();
});

it('shows an unavailable ID without retrying or running a query', async () => {
    mocks.local.getFile.mockRejectedValue(new Error('Canvas not found'));
    render(body('canvas://missing'));
    expect(await screen.findByTestId('canvas-embed-error')).toHaveTextContent('Canvas not found');
    expect(mocks.local.getFile).toHaveBeenCalledTimes(1);
    expect(mocks.local.runCanvas).not.toHaveBeenCalled();
});

it.each(['report', 'child'])('bounds document references, including self/cyclic markers (%s)', async id => {
    mocks.local.getFile.mockResolvedValue(document('canvas://report\n\ncanvas://child', id));
    render(body(`canvas://${id}`));
    await screen.findByTestId('canvas-embed-document');
    await waitFor(() => expect(mocks.local.getFile).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('canvas-embed-document')).toHaveTextContent('canvas://report');
    expect(screen.getAllByTestId('canvas-embed')).toHaveLength(1);
});
