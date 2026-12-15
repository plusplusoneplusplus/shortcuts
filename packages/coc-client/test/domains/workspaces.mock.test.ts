import { afterEach, describe, expect, it } from 'vitest';
import { CocClient } from '../../src';
import {
  startMockServer,
  type MockServer,
  type RecordedRequest,
} from '../mock-server';

describe('WorkspacesClient terminal routes (mock server)', () => {
  let mock: MockServer | undefined;

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('lists terminal sessions for a workspace', async () => {
    mock = await startMockServer();
    const response = {
      sessions: [
        { id: 'sess-1', pinned: true, workspaceId: 'repo/one' },
        { id: 'sess-2', pinned: false, workspaceId: 'repo/one' },
      ],
    };
    mock.on('GET', '/api/workspaces/repo%2Fone/terminals', { body: response });
    const client = createClient(mock);

    await expect(client.workspaces.listTerminals('repo/one')).resolves.toEqual(response);
    expectGetRequest(mock.requests[0], '/api/workspaces/repo%2Fone/terminals');
  });

  it('deletes a terminal session', async () => {
    mock = await startMockServer();
    mock.on('DELETE', '/api/workspaces/repo%2Fone/terminals/sess-1', { noContent: true });
    const client = createClient(mock);

    await expect(client.workspaces.deleteTerminal('repo/one', 'sess-1')).resolves.toBeUndefined();
    expectEmptyRequest(mock.requests[0], 'DELETE', '/api/workspaces/repo%2Fone/terminals/sess-1');
  });

  it('restarts an exited terminal session', async () => {
    mock = await startMockServer();
    const response = {
      session: { id: 'sess-2', workspaceId: 'repo/one', pinned: false, status: 'running' },
      cwdFallback: false,
    };
    mock.on('POST', '/api/workspaces/repo%2Fone/terminals/sess-1/restart', { body: response });
    const client = createClient(mock);

    await expect(client.workspaces.restartTerminal('repo/one', 'sess-1')).resolves.toEqual(response);
    expectEmptyRequest(mock.requests[0], 'POST', '/api/workspaces/repo%2Fone/terminals/sess-1/restart');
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

function expectEmptyJsonRequest(
  request: RecordedRequest,
  method: string,
  path: string,
): void {
  expect(request).toMatchObject({
    method,
    path,
    query: {},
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
