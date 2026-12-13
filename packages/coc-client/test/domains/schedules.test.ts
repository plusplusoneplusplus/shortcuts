import { describe, expect, it } from 'vitest';
import { SchedulesClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('SchedulesClient', () => {
  it('calls the move, api-token and events endpoints', async () => {
    const adapter = createMockAdapter({});
    const client = new SchedulesClient(adapter);

    await client.move('repo/a', 'schedule/1', 'repo');
    await client.createApiToken('repo/a', 'schedule/1');
    await client.deleteApiToken('repo/a', 'schedule/1');
    await client.events('repo/a', 'schedule/1');

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces/repo%2Fa/schedules/schedule%2F1/move',
      '/workspaces/repo%2Fa/schedules/schedule%2F1/api-token',
      '/workspaces/repo%2Fa/schedules/schedule%2F1/api-token',
      '/workspaces/repo%2Fa/schedules/schedule%2F1/events',
    ]);
    expect(adapter.calls[0].options).toMatchObject({ method: 'POST', body: { destination: 'repo' } });
    expect(adapter.calls[1].options).toMatchObject({ method: 'POST' });
    expect(adapter.calls[2].options).toMatchObject({ method: 'DELETE' });
    expect(client.firePath('repo/a', 'schedule/1')).toBe('/workspaces/repo%2Fa/schedules/schedule%2F1/fire');
  });

  it('posts instruction-refine requests with signal/timeout passthrough', async () => {
    const adapter = createMockAdapter({ refined: 'Cleaner instructions.', raw: 'Cleaner instructions.' });
    const client = new SchedulesClient(adapter);
    const controller = new AbortController();

    const result = await client.refine(
      'repo/a',
      { instructions: 'rough notes', hint: 'be specific', model: 'opus' },
      { signal: controller.signal, timeoutMs: 5000 },
    );

    expect(result).toEqual({ refined: 'Cleaner instructions.', raw: 'Cleaner instructions.' });
    expect(adapter.calls[0].path).toBe('/workspaces/repo%2Fa/schedules/refine');
    expect(adapter.calls[0].options).toMatchObject({
      method: 'POST',
      body: { instructions: 'rough notes', hint: 'be specific', model: 'opus' },
      signal: controller.signal,
      timeoutMs: 5000,
    });
  });
});
