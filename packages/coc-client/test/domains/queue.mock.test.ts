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

  it('pins the enqueue method, path and JSON body', async () => {
    mock = await startMockServer();
    const createdTask = mockQueuedTask({
      id: 'task/enqueued',
      repoId: 'repo/with/slashes',
      priority: 'high',
      status: 'queued',
    });
    const enqueueResponse = { task: createdTask };
    mock.on('POST', '/api/queue', { status: 201, body: enqueueResponse });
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

    expectJsonRequest(mock.requests[0], 'POST', '/api/queue', enqueueRequest);
  });

  it('propagates queue error envelopes as CocApiError instances', async () => {
    mock = await startMockServer();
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

    await expect(client.queue.enqueue({ type: '', payload: {} })).rejects.toMatchObject({
      name: 'CocApiError',
      status: 400,
      message: 'Invalid queue task payload',
      code: 'VALIDATION_FAILED',
      details: { fieldErrors: { type: 'Required' } },
    } satisfies Partial<CocApiError>);

    expectJsonRequest(mock.requests[0], 'POST', '/api/queue', { type: '', payload: {} });
  });
});

function createClient(mock: MockServer): CocClient {
  return new CocClient({ baseUrl: mock.url, fetch: globalThis.fetch });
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
