import { afterEach, describe, expect, it } from 'vitest';
import { CocClient } from '../../../../src/react/api/coc-client';
import { startMockServer, type MockServer, type RecordedRequest } from '../mock-server';

describe('AdminClient mock server contract', () => {
  let mock: MockServer | undefined;

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('round-trips the export and import routes', async () => {
    mock = await startMockServer();
    const preview = { valid: true, preview: { processCount: 2, workspaceCount: 1 } };
    mock.on('POST', '/api/admin/import/preview', { body: preview });
    mock.on('GET', '/api/admin/import-token', { body: { token: 'import-token', expiresIn: 300 } });
    mock.on('POST', '/api/admin/import', { body: { importedProcesses: 1, importedWorkspaces: 1, importedQueueFiles: 0, importedBlobFiles: 0, importedScheduleFiles: 0, importedRepoPreferenceFiles: 0, errors: [] } });
    const client = createClient(mock);

    await expect(client.admin.previewImport({ version: 1 })).resolves.toEqual(preview);
    await expect(client.admin.getImportToken()).resolves.toEqual({ token: 'import-token', expiresIn: 300 });
    await expect(client.admin.importData({ version: 1 }, { token: 'import-token', mode: 'merge' })).resolves.toMatchObject({ importedProcesses: 1 });

    expectJsonRequest(mock.requests[0], 'POST', '/api/admin/import/preview', { version: 1 });
    expectJsonRequest(mock.requests[2], 'POST', '/api/admin/import', { version: 1 }, { confirm: 'import-token', mode: 'merge' });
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
