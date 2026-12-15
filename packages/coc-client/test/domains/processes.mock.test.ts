import { afterEach, describe, expect, it, vi } from 'vitest';
import { CocApiError, CocClient, type CreateProcessRequest, type ProcessMessageRequest } from '../../src';
import { startMockServer, type MockServer, type RecordedRequest, mockProcess, mockProcessDetailResponse, mockProcessListResponse } from '../mock-server';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;

  constructor(readonly url: string, readonly init?: EventSourceInit) {
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }
}

describe('ProcessesClient mock server contract', () => {
  let mock: MockServer | undefined;

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
    FakeEventSource.instances = [];
    vi.restoreAllMocks();
  });

  it('creates processes with a JSON body and returns the server response', async () => {
    mock = await startMockServer();
    const created = mockProcess({ id: 'created-process', status: 'queued' });
    mock.on('POST', '/api/processes', request => ({
      body: {
        ...created,
        id: (request.body as CreateProcessRequest).id,
      },
    }));
    const client = createClient(mock);
    const input: CreateProcessRequest = {
      id: 'new-process',
      type: 'chat',
      promptPreview: 'Create me',
      status: 'queued',
      startTime: '2026-05-02T00:00:00.000Z',
      workspaceId: 'repo-a',
    };

    await expect(client.processes.create(input)).resolves.toMatchObject({ id: 'new-process' });

    expectJsonRequest(mock.requests[0], 'POST', '/api/processes', input);
  });

  it('passes create payloads through without client-side required-field validation', async () => {
    mock = await startMockServer();
    mock.on('POST', '/api/processes', { body: mockProcess({ id: 'server-decides' }) });
    const client = createClient(mock);

    await client.processes.create({} as CreateProcessRequest);

    expectJsonRequest(mock.requests[0], 'POST', '/api/processes', {});
  });

  it.each(['enqueue', 'immediate', 'steer'] as const)('sends %s follow-up messages as JSON', async deliveryMode => {
    mock = await startMockServer();
    const response = {
      processId: 'proc-1',
      turnIndex: deliveryMode === 'steer' ? 0 : -1,
      ...(deliveryMode === 'enqueue'
        ? { pendingMessage: { id: 'pending-1', content: 'hello', createdAt: '2026-05-02T00:00:00.000Z' } }
        : {}),
    };
    mock.on('POST', '/api/processes/proc%2F1/message', { body: response });
    const client = createClient(mock);
    const payload: ProcessMessageRequest = {
      content: 'hello',
      deliveryMode,
      mode: 'ask',
      skillNames: ['impl'],
      model: 'gpt-test',
    };

    await expect(client.processes.sendMessage('proc/1', payload, { workspace: 'repo/with/slashes' })).resolves.toEqual(response);

    expectJsonRequest(mock.requests[0], 'POST', '/api/processes/proc%2F1/message', payload, {
      workspace: 'repo/with/slashes',
    });
  });

  it('propagates sendMessage conflicts as CocApiError', async () => {
    mock = await startMockServer();
    mock.on('POST', '/api/processes/proc-1/message', {
      status: 409,
      body: {
        error: {
          message: 'Process is in a terminal state',
          code: 'CONFLICT',
          details: { status: 'completed' },
        },
      },
    });
    const client = createClient(mock);

    await expect(client.processes.sendMessage('proc-1', { content: 'again', deliveryMode: 'enqueue' })).rejects.toMatchObject({
      name: 'CocApiError',
      status: 409,
      message: 'Process is in a terminal state',
      code: 'CONFLICT',
      details: { status: 'completed' },
    } satisfies Partial<CocApiError>);
  });

  it('serializes pinned turn reads', async () => {
    mock = await startMockServer();
    mock.on('GET', '/api/processes/proc%2F1/turns/pinned', { body: { turns: [{ role: 'assistant', content: 'keep', timestamp: '2026-05-02T00:00:00.000Z', turnIndex: 2 }] } });
    const client = createClient(mock);

    await expect(client.processes.pinnedTurns('proc/1')).resolves.toMatchObject({ turns: [expect.objectContaining({ turnIndex: 2 })] });

    expect(mock.requests.map(request => request.path)).toEqual(['/api/processes/proc%2F1/turns/pinned']);
  });

});

function createClient(mock: MockServer): CocClient {
  return new CocClient({ baseUrl: mock.url, fetch: globalThis.fetch });
}

function expectGetRequest(request: RecordedRequest, path: string, query: Record<string, string> = {}): void {
  expect(request).toMatchObject({
    method: 'GET',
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
