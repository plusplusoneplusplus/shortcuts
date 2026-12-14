import { afterEach, describe, expect, it } from 'vitest';
import { CocClient } from '../../src';
import {
  startMockServer,
  type MockServer,
  type RecordedRequest,
} from '../mock-server';

describe('PreferencesClient mock coverage', () => {
  let mock: MockServer | undefined;

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('reads and updates task settings through typed preference methods', async () => {
    mock = await startMockServer();
    mock.on('GET', '/api/workspaces/repo%2Fa/tasks/settings', {
      body: {
        taskRootPath: 'C:\\repo\\.coc\\tasks',
        folderPaths: ['tasks'],
        hasDefaultFolderPaths: true,
      },
    });
    mock.on('PATCH', '/api/workspaces/repo%2Fa/tasks/settings', {
      body: { folderPaths: ['tasks', 'plans'] },
    });
    const client = createClient(mock);

    await expect(client.preferences.getTaskSettings('repo/a')).resolves.toEqual({
      taskRootPath: 'C:\\repo\\.coc\\tasks',
      folderPaths: ['tasks'],
      hasDefaultFolderPaths: true,
    });
    await expect(client.preferences.updateTaskSettings('repo/a', {
      folderPaths: ['tasks', 'plans'],
    })).resolves.toEqual({ folderPaths: ['tasks', 'plans'] });

    expectGetRequest(mock.requests[0], '/api/workspaces/repo%2Fa/tasks/settings');
    expectJsonRequest(mock.requests[1], 'PATCH', '/api/workspaces/repo%2Fa/tasks/settings', {
      folderPaths: ['tasks', 'plans'],
    });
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
