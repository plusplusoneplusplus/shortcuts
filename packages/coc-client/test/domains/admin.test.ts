import { describe, expect, it } from 'vitest';
import { AdminClient } from '../../src';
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

    await client.previewImport({ version: 1 });
    await client.getImportToken();
    await client.importData({ version: 1 }, { token: 'import-token', mode: 'merge' });

    expect(adapter.calls).toMatchObject([
      { path: '/admin/import/preview', options: { method: 'POST', body: { version: 1 } } },
      { path: '/admin/import-token' },
      {
        path: '/admin/import',
        options: { method: 'POST', query: { confirm: 'import-token', mode: 'merge' }, body: { version: 1 } },
      },
    ]);
  });

  it('passes force=1 for agent provider quota refreshes', async () => {
    const adapter = createMockAdapter({});
    const client = new AdminClient(adapter, {
      baseUrl: '',
      apiBasePath: '/api',
      fetch: globalThis.fetch,
      wsPath: '/ws',
    });

    await client.getAgentProvidersQuota();
    await client.getAgentProvidersQuota({ force: true });

    expect(adapter.calls).toMatchObject([
      { path: '/agent-providers/quota', options: undefined },
      { path: '/agent-providers/quota', options: { query: { force: '1' } } },
    ]);
  });

});
