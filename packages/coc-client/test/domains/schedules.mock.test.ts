import { afterEach, describe, expect, it } from 'vitest';
import { CocApiError, CocClient, type Schedule } from '../../src';
import { startMockServer, type MockServer, type RecordedRequest } from '../mock-server';

describe('SchedulesClient mock server contract', () => {
  let mock: MockServer | undefined;

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
  });

  it('pins the move route and propagates schedule API errors', async () => {
    mock = await startMockServer();
    const moved = mockSchedule({ id: 'sch-created', source: 'repo' });
    mock.on('POST', '/api/workspaces/ws-1/schedules/sch-created/move', { body: { schedule: moved } });
    mock.on('POST', '/api/workspaces/ws-1/schedules/missing/move', {
      status: 404,
      body: { error: { message: 'Schedule not found', code: 'SCHEDULE_NOT_FOUND', details: { scheduleId: 'missing' } } },
    });
    mock.on('GET', '/api/workspaces/repo%2Fwith%2Fslashes/schedules/repo%3Anightly%2Fcheck/events', { body: { source: null, skipped: [] } });
    const client = createClient(mock);

    await expect(client.schedules.move('ws-1', 'sch-created', 'repo')).resolves.toEqual({ schedule: moved });
    await expect(client.schedules.move('ws-1', 'missing', 'user')).rejects.toMatchObject({
      name: 'CocApiError',
      status: 404,
      message: 'Schedule not found',
      code: 'SCHEDULE_NOT_FOUND',
      details: { scheduleId: 'missing' },
    } satisfies Partial<CocApiError>);
    await expect(client.schedules.events('repo/with/slashes', 'repo:nightly/check')).resolves.toEqual({ source: null, skipped: [] });

    expectJsonRequest(mock.requests[0], 'POST', '/api/workspaces/ws-1/schedules/sch-created/move', { destination: 'repo' });
    expectJsonRequest(mock.requests[1], 'POST', '/api/workspaces/ws-1/schedules/missing/move', { destination: 'user' });
    expectEmptyRequest(mock.requests[2], 'GET', '/api/workspaces/repo%2Fwith%2Fslashes/schedules/repo%3Anightly%2Fcheck/events');
  });
});

function createClient(mock: MockServer): CocClient {
  return new CocClient({ baseUrl: mock.url, fetch: globalThis.fetch });
}

function mockSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch-1',
    name: 'Schedule',
    target: 'Run scheduled work',
    targetType: 'prompt',
    cron: '0 9 * * *',
    cronDescription: 'Every day at 09:00',
    params: {},
    onFailure: 'notify',
    status: 'active',
    isRunning: false,
    nextRun: '2026-05-02T09:00:00.000Z',
    createdAt: '2026-05-01T09:00:00.000Z',
    ...overrides,
  };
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
