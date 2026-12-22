import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TeamsOperationError } from '@plusplusoneplusplus/coc-native';
import { TeamsChatsRuntime, type TeamsChatClient } from '../../src/server/messaging/teams-chats-runtime';
import { TeamsMessagingManager } from '../../src/server/messaging/teams-messaging-manager';

type Region = 'amer' | 'emea' | 'apac';

/** A chat client whose chat list works only in some regions. */
function fakeClient(region: Region, works: Region[], tried: Region[], failure?: Error): TeamsChatClient {
    return {
        async listChats() {
            tried.push(region);
            if (failure) {throw failure;}
            if (!works.includes(region)) {throw new TeamsOperationError('not found', 'ic3', 'rejected', 'not-attempted');}
            return { items: [], rawCount: 0 };
        },
        async account() { return { tenantId: 't', userId: 'me' }; },
        dispose() {},
    } as unknown as TeamsChatClient;
}

describe('TeamsChatsRuntime region detection', () => {
    let tmpDir: string;
    let runtime: TeamsChatsRuntime | undefined;

    beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-teams-region-')); });
    afterEach(() => { runtime?.dispose(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

    function start(works: Region[], failure?: Error) {
        let region: Region | null = null;
        const listeners: (() => void)[] = [];
        const tried: Region[] = [];
        const adopted: Region[] = [];
        runtime = new TeamsChatsRuntime({
            dataDir: tmpDir,
            openStore: null,
            teams: {
                getIc3Region: () => region,
                onIc3RegionChange: l => { listeners.push(l); return () => {}; },
                adoptIc3Region: r => { adopted.push(r); region = r; listeners.forEach(l => l()); return true; },
            },
            createClient: options => fakeClient(options.region as Region, works, tried, failure),
        });
        return { tried, adopted, runtime };
    }

    it('saves the first region whose chats load, and becomes ready', async () => {
        const { tried, adopted, runtime } = start(['emea', 'apac']);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(tried).toEqual([]);
        await runtime.refreshStatus();
        expect(tried).toEqual(['amer', 'emea']);
        expect(adopted).toEqual(['emea']);
        expect(runtime.status.state).toBe('ready');
    });

    it('stops at a missing sign-in and says how to sign in', async () => {
        const { tried, adopted, runtime } = start([], new TeamsOperationError('no token', 'ic3', 'authentication', 'not-attempted'));
        await runtime.refreshStatus();
        expect(tried).toEqual(['amer']);
        expect(adopted).toEqual([]);
        expect(runtime.status.state).toBe('not-configured');
        expect(runtime.status.error).toMatch(/az login/);
    });

    it('asks for the region by hand when no region works', async () => {
        const { tried, adopted, runtime } = start([]);
        await runtime.refreshStatus();
        expect(tried).toEqual(['amer', 'emea', 'apac']);
        expect(adopted).toEqual([]);
        expect(runtime.status.error).toMatch(/Admin > Teams/);
    });

    it('keeps a region picked by hand and saves a found one only while none is set', async () => {
        const manager = new TeamsMessagingManager(tmpDir);
        let changes = 0;
        manager.onIc3RegionChange(() => { changes++; });
        expect(manager.adoptIc3Region('emea')).toBe(true);
        expect(manager.getIc3Region()).toBe('emea');
        expect(changes).toBe(1);
        expect(new TeamsMessagingManager(tmpDir).getIc3Region()).toBe('emea');
        expect(manager.adoptIc3Region('amer')).toBe(false);
        expect(manager.getIc3Region()).toBe('emea');
    });
});
