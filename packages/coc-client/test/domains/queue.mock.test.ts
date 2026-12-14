import { afterEach, describe, expect, it } from 'vitest';
import { CocApiError, CocClient, type EnqueueTaskRequest } from '../../src';
import {
  mockQueuedTask,
  startMockServer,
  type MockServer,
  type RecordedRequest,
} from '../mock-server';

describe('QueueClient mock server contract', () => {
  let mock: MockServer | undefined;

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('pins enqueue and cancel methods, paths and JSON bodies', async () => {
    mock = await startMockServer();
    const createdTask = mockQueuedTask({
      id: 'task/enqueued',
      repoId: 'repo/with/slashes',
      priority: 'high',
      status: 'queued',
    });
    const enqueueResponse = { task: createdTask };
    mock.on('POST', '/api/queue', { status: 201, body: enqueueResponse });
    mock.on('DELETE', '/api/queue/task%2Fencoded', { body: { cancelled: true } });
    const client = createClient(mock);
    const enqueueRequest: EnqueueTaskRequest = {
      type: 'chat',
      priority: 'high',
      repoId: 'repo/with/slashes',
      folderPath: 'packages/coc-client',
      payload: { prompt: 'Test queue client', tags: ['client', 'queue'] },
      config: { model: 'gpt-5.4', timeoutMs: 120000 },
      displayName: 'Queue client test',
      clientToken: 'token-1',
    };

    await expect(client.queue.enqueue(enqueueRequest)).resolves.toEqual(enqueueResponse);
    await expect(client.queue.cancel('task/encoded', { reason: 'No longer needed' })).resolves.toEqual({ cancelled: true });

    expectJsonRequest(mock.requests[0], 'POST', '/api/queue', enqueueRequest);
    expectJsonRequest(mock.requests[1], 'DELETE', '/api/queue/task%2Fencoded', { reason: 'No longer needed' });
  });

  it('encodes task IDs for task detail, image, and resolved-prompt reads', async () => {
    mock = await startMockServer();
    const task = mockQueuedTask({
      id: 'task/with spaces',
      payload: { prompt: 'Line 1\nLine 2', hasImages: true, imagesCount: 1 },
    });
    const imagesResponse = { images: ['data:image/png;base64,AAECAwQ='] };
    const promptResponse = {
      taskId: 'task/with spaces',
      type: 'chat',
      resolvedPrompt: '=== Prompt ===\nLine 1\nLine 2',
      planFileContent: '# Plan\n\nUse typed queue calls.',
    };
    mock.on('GET', '/api/queue/task%2Fwith%20spaces', { body: { task } });
    mock.on('GET', '/api/queue/task%2Fwith%20spaces/images', { body: imagesResponse });
    mock.on('GET', '/api/queue/task%2Fwith%20spaces/resolved-prompt', { body: promptResponse });
    const client = createClient(mock);

    await expect(client.queue.getTask('task/with spaces')).resolves.toEqual({ task });
    await expect(client.queue.images('task/with spaces')).resolves.toEqual(imagesResponse);
    await expect(client.queue.resolvedPrompt('task/with spaces')).resolves.toEqual(promptResponse);

    expectGetRequest(mock.requests[0], '/api/queue/task%2Fwith%20spaces');
    expectGetRequest(mock.requests[1], '/api/queue/task%2Fwith%20spaces/images');
    expectGetRequest(mock.requests[2], '/api/queue/task%2Fwith%20spaces/resolved-prompt');
  });

  it('propagates queue error envelopes as CocApiError instances', async () => {
    mock = await startMockServer();
    mock.on('DELETE', '/api/queue/missing%2Ftask', {
      status: 404,
      body: {
        error: {
          message: 'Task not found',
          code: 'TASK_NOT_FOUND',
          details: { taskId: 'missing/task' },
        },
      },
    });
    mock.on('POST', '/api/queue', {
      status: 400,
      body: {
        error: {
          message: 'Invalid queue task payload',
          code: 'VALIDATION_FAILED',
          details: { fieldErrors: { type: 'Required' } },
        },
      },
    });
    const client = createClient(mock);

    await expect(client.queue.cancel('missing/task')).rejects.toMatchObject({
      name: 'CocApiError',
      status: 404,
      message: 'Task not found',
      code: 'TASK_NOT_FOUND',
      details: { taskId: 'missing/task' },
    } satisfies Partial<CocApiError>);
    await expect(client.queue.enqueue({ type: '', payload: {} })).rejects.toMatchObject({
      name: 'CocApiError',
      status: 400,
      message: 'Invalid queue task payload',
      code: 'VALIDATION_FAILED',
      details: { fieldErrors: { type: 'Required' } },
    } satisfies Partial<CocApiError>);

    expectEmptyRequest(mock.requests[0], 'DELETE', '/api/queue/missing%2Ftask');
    expectJsonRequest(mock.requests[1], 'POST', '/api/queue', { type: '', payload: {} });
  });
});

function createClient(mock: MockServer): CocClient {
  return new CocClient({ baseUrl: mock.url, fetch: globalThis.fetch });
}

function expectGetRequest(request: RecordedRequest, path: string, query: Record<string, string> = {}): void {
  expectEmptyRequest(request, 'GET', path, query);
}

function expectEmptyRequest(
  request: RecordedRequest,
  method: string,
  path: string,
  query: Record<string, string> = {},
): void {
  expect(request).toMatchObject({
    method,
    path,
    query,
    rawBody: '',
    body: undefined,
  });
  expect(request.headers['content-type']).toBeUndefined();
}

function expectJsonRequest(
  request: RecordedRequest,
  method: string,
  path: string,
  body: unknown,
  query: Record<string, string> = {},
): void {
  expect(request).toMatchObject({
    method,
    path,
    query,
    rawBody: JSON.stringify(body),
    body,
  });
  expect(request.headers['content-type']).toBe('application/json');
}
