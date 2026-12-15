import { describe, expect, it } from 'vitest';
import { SchedulesClient } from '../../../../src/react/api/coc-client/domains/schedules';

describe('SchedulesClient', () => {
  it('builds the API trigger fire path with encoded segments', () => {
    const client = new SchedulesClient({ request: async () => undefined } as never);
    expect(client.firePath('repo/one', 'daily report')).toBe('/workspaces/repo%2Fone/schedules/daily%20report/fire');
  });
});
