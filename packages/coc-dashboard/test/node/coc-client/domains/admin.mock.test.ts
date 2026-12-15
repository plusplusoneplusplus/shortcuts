import { afterEach, describe, expect, it } from 'vitest';
import { CocClient } from '../../../../src/react/api/coc-client';
import { startMockServer, type MockServer, type RecordedRequest } from '../mock-server';

describe('AdminClient mock server contract', () => {
  let mock: MockServer | undefined;

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('round-trips the import route', async () => {
    mock = await startMockServer();
    mock.on('POST', '/api/admin/import', { body: { importedProcesses: 1, importedWorkspaces: 1, importedQueueFiles: 0, importedBlobFiles: 0, importedScheduleFiles: 0, importedRepoPreferenceFiles: 0, errors: [] } });
    const client = createClient(mock);

    await expect(client.admin.importData({ version: 1 }, { mode: 'merge' })).resolves.toMatchObject({ importedProcesses: 1 });

    expectJsonRequest(mock.requests[0], 'POST', '/api/admin/import', { version: 1 }, { mode: 'merge' });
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
