import { describe, expect, it } from 'vitest';
import { CanvasesClient } from '../../src';
import type { Canvas } from '../../src';
import { createMockAdapter } from './helpers';

const KUSTO_CANVAS: Canvas = {
  id: 'kusto-abc123',
  workspaceId: 'ws-1',
  title: 'Kusto Query',
  type: 'kusto',
  revision: 2,
  createdAt: '2026-07-18T00:00:00.000Z',
  updatedAt: '2026-07-18T00:00:01.000Z',
  lastEditor: 'user',
  content: '{"query":"StormEvents | take 10","clusterUrl":"https://help.kusto.windows.net","database":"Samples","columns":[],"rows":[],"truncated":false}',
};

describe('CanvasesClient (Copilot extensions)', () => {
  it('reopens the saved canvas using encoded owner and canvas segments', async () => {
    const response = {
      success: true, canvasId: 'canvas/2', instanceId: 'instance-1',
      title: 'Extension', extensionKey: 'ws/1:board', embed: 'canvas://canvas/2',
      url: 'http://127.0.0.1:3210/',
    };
    const adapter = createMockAdapter(response);
    const client = new CanvasesClient(adapter);
    expect(await client.openCopilotExtension('ws/1', 'canvas/2')).toEqual(response);
    expect(adapter.calls[0]).toMatchObject({
      path: '/workspaces/ws%2F1/canvases/canvas%2F2/copilot-extension/open',
      options: { method: 'POST', body: {} },
    });
  });

  it('preserves a reopening response without a URL', async () => {
    const response = {
      success: true, canvasId: 'canvas-1', instanceId: 'instance-1',
      title: 'Extension', extensionKey: 'global:board', embed: 'canvas://canvas-1',
    };
    const client = new CanvasesClient(createMockAdapter(response));
    expect(await client.openCopilotExtension('ws one', 'canvas-1')).toEqual(response);
  });

  it('lists discovered extensions for the "+" menu', async () => {
    const extensions = [{ extensionKey: 'ws/1:board', name: 'board', description: 'Board' }];
    const adapter = createMockAdapter({ extensions });
    const client = new CanvasesClient(adapter);
    expect(await client.listCopilotExtensions('ws/1')).toEqual(extensions);
    expect(adapter.calls[0]).toMatchObject({ path: '/workspaces/ws%2F1/canvas-extensions' });
  });

  it('opens an extension by key in a chat', async () => {
    const response = {
      success: true, canvasId: 'canvas-1', instanceId: 'instance-1',
      title: 'Board', extensionKey: 'ws:board', embed: 'canvas://canvas-1',
    };
    const adapter = createMockAdapter(response);
    const client = new CanvasesClient(adapter);
    expect(await client.openCopilotExtensionByKey('ws/1', { processId: 'chat-1', extensionKey: 'ws:board' })).toEqual(response);
    expect(adapter.calls[0]).toMatchObject({
      path: '/workspaces/ws%2F1/canvas-extensions/open',
      options: { method: 'POST', body: { processId: 'chat-1', extensionKey: 'ws:board' } },
    });
  });
});
