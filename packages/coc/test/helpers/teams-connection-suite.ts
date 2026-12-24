/**
 * What the Teams channel bridge does without a sign-in, whichever server has
 * it: its settings, why it does not connect, and the history of the attempts.
 * Nothing here reaches Teams.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createTeamsMessaging } from '../../src/server/messaging/teams-messaging-handler';
import type { TeamsConnection, TeamsMessagingConfig } from '../../src/server/messaging/teams-messaging-manager';

export interface TeamsConnectionTarget { manager: TeamsConnection; close(): Promise<void> }

const TENANT = '11111111-1111-4111-8111-111111111111';

export function teamsConnectionSuite(open: (dataDir: string) => Promise<TeamsConnectionTarget>): void {
    const closing: (() => Promise<void> | void)[] = [];
    afterEach(async () => { for (const close of closing.splice(0).reverse()) {await close();} });

    async function setup(saved?: string) {
        const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-teams-connection-')));
        closing.push(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
        const file = path.join(dataDir, 'teams-messaging.json');
        if (saved !== undefined) {fs.writeFileSync(file, saved);}
        const { manager, close } = await open(dataDir);
        closing.push(close);
        manager.setMessageHandler(async () => {});
        const { ops } = createTeamsMessaging({ dataDir, manager, getObservabilityEnabled: () => true });
        return { manager, ops, read: () => JSON.parse(fs.readFileSync(file, 'utf-8')) };
    }

    it('starts off, named after the machine, and saves what is set', async () => {
        const { manager, ops, read } = await setup();
        expect(await ops.getStatus()).toMatchObject({
            connectionId: null, enabled: false, status: 'disconnected', error: null, teamName: 'Coc', botName: 'CoC', enableTrouter: false,
            channelName: expect.stringMatching(/^CoC-/), ic3Region: null, tenantId: null, clientId: null, authStatus: null,
            notificationStatus: { state: 'disabled', error: null },
        });
        const set = { tenantId: TENANT, enabled: true, enableTrouter: true, teamName: 'Mine', ic3Region: 'emea' };
        expect(await ops.updateConfig(set)).toMatchObject({ ...set, authStatus: 'required', notificationStatus: { state: 'stopped', error: null } });
        expect(read()).toMatchObject({ ...set, outboundBackend: 'graph' });
        expect(manager.getIc3Region()).toBe('emea');
        expect(await ops.updateConfig({ tenantId: '' })).toMatchObject({ tenantId: null, authStatus: null });
        expect(read()).not.toHaveProperty('tenantId');
    });

    it('refuses settings that make no sense', async () => {
        const { ops, read } = await setup('{"teamName":"Kept"}');
        for (const [patch, message] of [
            [{ tenantId: 'x' }, 'tenantId must be a GUID'], [{ clientId: 1 }, 'clientId must be a GUID'],
            [{ outboundBackend: 'mcp' }, 'outboundBackend must be graph'], [{ enableTrouter: 'yes' }, 'enableTrouter must be a boolean'],
            [{ ic3Region: 'mars' }, 'IC3 region must be amer, emea, apac, or null (unconfigured)'],
        ] as const) {
            await expect(ops.updateConfig(patch)).rejects.toMatchObject({ statusCode: 400, message });
        }
        expect(read()).toEqual({ teamName: 'Kept' });
    });

    it('keeps a region set by hand', async () => {
        const { manager, read } = await setup();
        await manager.readStatus();
        let changes = 0;
        const stop = manager.onIc3RegionChange(() => { changes++; });
        expect(await manager.adoptIc3Region('mars' as never)).toBe(false);
        expect(await manager.adoptIc3Region('apac')).toBe(true);
        expect(await manager.adoptIc3Region('amer')).toBe(false);
        expect([read().ic3Region, manager.getIc3Region(), changes]).toEqual(['apac', 'apac', 1]);
        stop();
        await manager.updateConfig({ ic3Region: null });
        expect([manager.getIc3Region(), changes]).toEqual([null, 1]);
    });

    it('says what is wrong with the saved settings', async () => {
        for (const [saved, status, error] of [
            ['{"outboundBackend":"mcp"}', 'disconnected', 'Invalid saved outbound backend; configure Teams connection settings and reconnect'],
            ['{"ic3Region":"mars"}', 'disconnected', 'Invalid saved IC3 region; configure Teams connection settings and reconnect'],
            ['{', 'error', expect.stringMatching(/^Cannot read Teams settings: /)],
        ] as const) {
            const { ops } = await setup(saved);
            expect(await ops.getStatus()).toMatchObject({ status, error });
        }
        const { ops } = await setup('{"outboundBackend":"mcp"}');
        await expect(ops.updateConfig({ enabled: true })).rejects.toMatchObject({ message: 'Configure a valid outboundBackend before updating Teams settings' });
        expect(await ops.updateConfig({ outboundBackend: 'graph' })).toMatchObject({ error: null });
    });

    it('says why it does not connect, and remembers it', async () => {
        const { manager, ops } = await setup();
        const refused = async (config: Partial<TeamsMessagingConfig>, message: string, status: string) => {
            await manager.updateConfig(config);
            await expect(ops.reconnect()).rejects.toMatchObject({ statusCode: 500, message });
            expect(await ops.getStatus()).toMatchObject({ status, error: message });
        };
        await refused({ enabled: false }, 'Teams integration is disabled', 'disconnected');
        await refused({ enabled: true }, 'Configure the Teams messaging tenant ID and sign in', 'error');
        await refused({ tenantId: TENANT }, 'Authentication failed: LoginRequired.', 'error');
        await expect(manager.sendMessage('hi')).rejects.toThrow('Teams channel is unavailable');
        const { attempts, total } = await ops.listAttempts({ limit: 2 });
        expect(total).toBe(3);
        expect(attempts).toMatchObject([
            { result: 'failed', stage: 'authenticating', failureCategory: 'authentication' }, { result: 'failed', stage: 'started', failureCategory: 'configuration' },
        ]);
        const { id } = attempts[0] as { id: string };
        expect(await ops.getAttempt(id)).toMatchObject({ attempt: { id, phases: [{ stage: 'started' }, { stage: 'authenticating' }], events: [], pollSuccessCount: 0 } });
    });
}
