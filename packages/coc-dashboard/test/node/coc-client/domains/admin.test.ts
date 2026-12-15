import { describe, expect, it } from 'vitest';
import { AdminClient } from '../../../../src/react/api/coc-client';
import { createMockAdapter } from './helpers';

describe('AdminClient', () => {
  it('calls admin JSON endpoints with typed request payloads and queries', async () => {
    const adapter = createMockAdapter({});
    const client = new AdminClient(adapter, {
      baseUrl: '',
      apiBasePath: '/api',
      fetch: globalThis.fetch,
      wsPath: '/ws',
    });

    await client.importData({ version: 1 }, { mode: 'merge' });

    expect(adapter.calls).toMatchObject([
      {
        path: '/admin/import',
        options: { method: 'POST', query: { mode: 'merge' }, body: { version: 1 } },
      },
    ]);
  });

});
