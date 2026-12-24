import * as path from 'node:path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { describe } from 'vitest';
import { TeamsMessagingManager } from '../../../src/server/messaging/teams-messaging-manager';
import { teamsConnectionSuite } from '../../helpers/teams-connection-suite';

describe('the Teams connection in Node', () => {
    teamsConnectionSuite(async dataDir => {
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const manager = new TeamsMessagingManager(dataDir, { getObservabilityEnabled: () => true, getDatabase: () => store.getDatabase() });
        return { manager, close: async () => { manager.dispose(); store.close(); } };
    });
});
