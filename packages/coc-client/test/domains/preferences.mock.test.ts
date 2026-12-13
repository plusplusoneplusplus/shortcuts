import { afterEach, describe, expect, it } from 'vitest';
import { CocApiError, CocClient } from '../../src';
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

  it('records skill usage twice and reads filtered usage without client-side de-duping', async () => {
    mock = await startMockServer();
    const first = { skillName: 'impl', timestamp: '2026-05-02T09:00:00.000Z' };
    const second = { skillName: 'impl', timestamp: '2026-05-02T09:05:00.000Z' };
    mock.on('PATCH', '/api/workspaces/repo%2Fa/preferences/skill-usage', [
      { body: first },
      { body: second },
    ]);
    mock.on('GET', '/api/workspaces/repo%2Fa/preferences/skill-usage', {
      body: { usage: [second] },
    });
    const client = createClient(mock);

    await expect(client.preferences.recordSkillUsage('repo/a', 'impl')).resolves.toEqual(first);
    await expect(client.preferences.recordSkillUsage('repo/a', 'impl')).resolves.toEqual(second);
    await expect(client.preferences.getSkillUsage('repo/a', {
      skillName: 'impl',
      since: '2026-05-02T09:01:00.000Z',
    })).resolves.toEqual({ usage: [second] });

    expectJsonRequest(mock.requests[0], 'PATCH', '/api/workspaces/repo%2Fa/preferences/skill-usage', {
      skillName: 'impl',
    });
    expectJsonRequest(mock.requests[1], 'PATCH', '/api/workspaces/repo%2Fa/preferences/skill-usage', {
      skillName: 'impl',
    });
    expectGetRequest(mock.requests[2], '/api/workspaces/repo%2Fa/preferences/skill-usage', {
      skillName: 'impl',
      since: '2026-05-02T09:01:00.000Z',
    });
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

  it('preserves explicit empty LLM tool override arrays', async () => {
    mock = await startMockServer();
    mock.on('GET', '/api/workspaces/repo%2Fa/llm-tools-config', {
      body: {
        tools: [{ name: 'create_update_work_item', label: 'Create/Update Work Item', description: 'Creates bugs and work items.', enabledByDefault: true }],
        disabledLlmTools: ['create_update_work_item'],
      },
    });
    mock.on('PUT', '/api/workspaces/repo%2Fa/llm-tools-config', {
      body: {
        tools: [{ name: 'create_update_work_item', label: 'Create/Update Work Item', description: 'Creates bugs and work items.', enabledByDefault: true }],
        disabledLlmTools: [],
      },
    });
    const client = createClient(mock);

    await expect(client.preferences.getLlmToolsConfig('repo/a')).resolves.toEqual({
      tools: [{ name: 'create_update_work_item', label: 'Create/Update Work Item', description: 'Creates bugs and work items.', enabledByDefault: true }],
      disabledLlmTools: ['create_update_work_item'],
    });
    await expect(client.preferences.updateLlmToolsConfig('repo/a', {
      disabledLlmTools: [],
    })).resolves.toEqual({
      tools: [{ name: 'create_update_work_item', label: 'Create/Update Work Item', description: 'Creates bugs and work items.', enabledByDefault: true }],
      disabledLlmTools: [],
    });

    expectGetRequest(mock.requests[0], '/api/workspaces/repo%2Fa/llm-tools-config');
    expectJsonRequest(mock.requests[1], 'PUT', '/api/workspaces/repo%2Fa/llm-tools-config', {
      disabledLlmTools: [],
    });
  });

  it('propagates skill usage errors as CocApiError instances', async () => {
    mock = await startMockServer();
    mock.on('PATCH', '/api/workspaces/repo%2Fa/preferences/skill-usage', {
      status: 400,
      body: {
        error: {
          message: '`skillName` is required',
          code: 'BAD_REQUEST',
        },
      },
    });
    const client = createClient(mock);

    await expect(client.preferences.recordSkillUsage('repo/a', '')).rejects.toMatchObject({
      name: 'CocApiError',
      status: 400,
      message: '`skillName` is required',
      code: 'BAD_REQUEST',
    } satisfies Partial<CocApiError>);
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
