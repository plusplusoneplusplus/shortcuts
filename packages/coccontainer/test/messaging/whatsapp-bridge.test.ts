/**
 * Tests for WhatsAppBridge — mocks bot, WS relay, store, and agent store.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as yaml from 'js-yaml';
import { resolveConfig } from '../../src/config';
import { MessagingError } from '@plusplusoneplusplus/coc-native';

// Track all created bot instances
let botInstances: Array<{
    opts: any;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
}> = [];

vi.mock('@plusplusoneplusplus/coc-connector/whatsapp', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-connector/whatsapp')>();
    return {
        ...actual,
        WhatsAppBot: class MockWhatsAppBot {
            opts: any;
            start = vi.fn();
            stop = vi.fn();
            send = vi.fn().mockResolvedValue('wamid.out-001');
            createGroup = vi.fn().mockResolvedValue('created@g.us');
            getStatus = vi.fn().mockReturnValue('connected');
            getMirrorAccountKey = vi.fn().mockReturnValue('account-one');
            getNativeStatus = vi.fn().mockReturnValue('qr-pending');
            getLastQR = vi.fn().mockReturnValue('fresh-qr');
            getLastError = vi.fn().mockReturnValue(null);
            constructor(opts: any) {
                this.opts = opts;
                botInstances.push(this as any);
            }
        },
    };
});

import { MessagingStore } from '../../src/messaging/messaging-store';
import { WhatsAppBridge, type WhatsAppBridgeOptions } from '../../src/messaging/whatsapp-bridge';
import { chatRpcOverRest } from '../helpers/chat-rpc-over-rest';

/** Spy on fetch to the agent; the bridge's ChatService reads reach the spy as the old `GET /api/processes/:id`. */
function spyFetch() {
    const agent = { fetch: globalThis.fetch.bind(globalThis) as typeof fetch };
    const spy = vi.spyOn(agent, 'fetch');
    vi.stubGlobal('fetch', chatRpcOverRest((input, init) => agent.fetch(input, init)));
    return spy;
}

function createMockAgentStore() {
    return {
        add: vi.fn(),
        remove: vi.fn(),
        rename: vi.fn(),
        update: vi.fn(),
        list: vi.fn().mockReturnValue([
            { id: 'agent-a', name: 'Agent-A', address: 'http://localhost:4000', status: 'online' as const, lastSeenAt: null, createdAt: '' },
        ]),
        get: vi.fn().mockImplementation((id: string) => {
            if (id === 'agent-a') return { id: 'agent-a', name: 'Agent-A', address: 'http://localhost:4000', status: 'online', lastSeenAt: null, createdAt: '' };
            return undefined;
        }),
        updateStatus: vi.fn(),
        close: vi.fn(),
    };
}

function createMockTunnelBridge() {
    return {
        start: vi.fn(),
        stop: vi.fn(),
        stopAll: vi.fn(),
        getLocalUrl: vi.fn().mockReturnValue(undefined),
        list: vi.fn().mockReturnValue([]),
    };
}

/** Get the last created mock bot instance. */
function lastBot() {
    return botInstances[botInstances.length - 1];
}

/** Helper: emit a WS relay process-updated message and wait for async processing. */
function emitProcessUpdate(wsRelay: EventEmitter, agentId: string, agentName: string, processUpdate: Record<string, unknown>) {
    wsRelay.emit('message', {
        agentId,
        agentName,
        data: JSON.stringify(processUpdate),
    });
}

describe('WhatsAppBridge', () => {
    let tmpDir: string;
    let wsRelay: EventEmitter;
    let opts: WhatsAppBridgeOptions;

    beforeEach(() => {
        botInstances = [];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bridge-test-'));
        wsRelay = new EventEmitter();

        opts = {
            config: {
                enabled: true,
                sessionDir: path.join(tmpDir, 'wa-session'),
                groupJid: 'group@g.us',
                userName: 'CoC',
            },
            dataDir: tmpDir,
            wsRelay: wsRelay as any,
            agentStore: createMockAgentStore() as any,
            tunnelBridge: createMockTunnelBridge() as any,
        };
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        await new Promise(r => setTimeout(r, 50));
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* Windows EBUSY */ }
    });

    it.each(['missing', 'different', 'storage failure'])('blocks inbound routes and group creation with %s identity evidence', async reason => {
        const bridge = new WhatsAppBridge(opts);
        const fetchSpy = spyFetch();
        try {
            await bridge.start();
            const store = (bridge as any).store as MessagingStore;
            for (const workspace of ['ws-one', 'ws-two']) {
                store.bindMessage(workspace, workspace, 'agent-a', workspace, workspace);
            }
            store.setGlobalSession('group@g.us', 'old-global', 'agent-a');
            const bot = lastBot() as any;
            if (reason === 'storage failure') {
                vi.spyOn(store, 'acceptsWhatsAppAccount').mockImplementation(() => { throw new Error('private storage details'); });
            } else {
                bot.getMirrorAccountKey.mockReturnValue(reason === 'missing' ? undefined : 'account-two');
            }
            for (const workspace of ['ws-one', 'ws-two']) {
                await bot.opts.onMessage({ senderJid: 'group@g.us', messageId: workspace, text: 'Continue', quotedMessageId: workspace });
            }
            await bot.opts.onMessage({ senderJid: 'group@g.us', messageId: 'global', text: '[global] Continue' });
            opts.config.groupJid = undefined;
            bot.opts.onStatusChange('connected');
            await (bridge as any).ensureGroup();
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(bot.createGroup).not.toHaveBeenCalled();
            expect(bridge.getWhatsAppStatus().error).toMatch(/account/);
            expect(bridge.getWhatsAppStatus().error).not.toContain('private');
            expect(store.hasGroupCreation()).toBe(false);
        } finally {
            await bridge.stop();
            fetchSpy.mockRestore();
        }
    });

    it('rejects a late global-session result after paired identity changes', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        let finish!: (response: Response) => void;
        const fetchSpy = spyFetch().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        try {
            const pending = lastBot().opts.onMessage({ senderJid: 'group@g.us', messageId: 'new', text: '[global] Start' });
            (lastBot() as any).getMirrorAccountKey.mockReturnValue('account-two');
            finish(new Response(JSON.stringify({ chat: { id: 'late-global' } })));
            await pending;
            expect((bridge as any).store.getGlobalSession('group@g.us')).toBeNull();
            expect(fetchSpy).toHaveBeenCalledOnce();
        } finally {
            await bridge.stop();
            fetchSpy.mockRestore();
        }
    });

    it('retains uncertain group admission when identity changes during creation', async () => {
        opts.config.groupJid = undefined;
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        try {
            const bot = lastBot() as any;
            let finish!: (jid: string) => void;
            bot.createGroup.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
            const pending = (bridge as any).ensureGroup();
            bot.getMirrorAccountKey.mockReturnValue('account-two');
            finish('late-group@g.us');
            await pending;
            expect(opts.config.groupJid).toBeUndefined();
            expect((bridge as any).store.hasGroupCreation()).toBe(true);
            bot.getMirrorAccountKey.mockReturnValue('account-one');
            await (bridge as any).ensureGroup();
            expect(bot.createGroup).toHaveBeenCalledOnce();
        } finally {
            await bridge.stop();
        }
    });

    it('preserves the account pin and uncertain admissions through repair and restart', async () => {
        let bridge = new WhatsAppBridge(opts);
        try {
            await bridge.start();
            const store = (bridge as any).store as MessagingStore;
            store.claimGroupCreation();
            store.claimWhatsAppDelivery('owner', 0, 0);
            await bridge.reconnect();
            (lastBot() as any).getMirrorAccountKey.mockReturnValue('account-two');
            await (bridge as any).ensureGroup();
            expect((lastBot() as any).createGroup).not.toHaveBeenCalled();
            expect(bridge.getWhatsAppStatus().error).toContain('Re-pair the original account');
            await bridge.stop();
            bridge = new WhatsAppBridge(opts);
            await bridge.start(); // Original account can resume, without resetting delivery evidence.
            const restored = (bridge as any).store as MessagingStore;
            expect(bridge.getWhatsAppStatus().error).toContain('Group creation outcome');
            expect(restored.claimWhatsAppDelivery('owner', 0, 0)).toBe(false);
            expect(restored.hasGroupCreation()).toBe(true);
            expect(restored.acceptsWhatsAppAccount('account-two')).toBe(false);
        } finally {
            await bridge.stop();
        }
    });

    it('should start and attach WS listener', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();

        expect(botInstances).toHaveLength(1);
        expect(lastBot().start).toHaveBeenCalledOnce();
        expect(wsRelay.listenerCount('message')).toBe(1);

        await bridge.stop();
        expect(wsRelay.listenerCount('message')).toBe(0);
        expect(lastBot().stop).toHaveBeenCalledOnce();
    });

    it('does not attach a relay listener after shutdown interrupts startup', async () => {
        const bridge = new WhatsAppBridge(opts);
        const starting = bridge.start();
        // The mock start resolves on a microtask, after stop revokes this lifetime.
        await bridge.stop();
        await starting;
        expect(wsRelay.listenerCount('message')).toBe(0);
        expect((bridge as any).store).toBeNull();
    });

    it('closes the captured store even when native shutdown fails', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const store = (bridge as any).store as MessagingStore;
        const close = vi.spyOn(store, 'close');
        lastBot().stop.mockRejectedValue(new Error('shutdown failure'));
        await expect(bridge.stop()).rejects.toThrow('shutdown failure');
        expect(close).toHaveBeenCalledOnce();
        expect((bridge as any).store).toBeNull();
        expect(wsRelay.listenerCount('message')).toBe(0);
    });

    it('does not reopen pairing after shutdown interrupts repair', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        let finish!: () => void;
        lastBot().stop.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
        const repairing = bridge.reconnect();
        const stopping = bridge.stop();
        finish();
        await Promise.all([repairing, stopping]);
        expect(botInstances).toHaveLength(1);
        expect(wsRelay.listenerCount('message')).toBe(0);
        expect((bridge as any).store).toBeNull();
    });

    it('waits for native shutdown before concurrent starts reopen the auth database', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const retired = lastBot();
        const store = (bridge as any).store as MessagingStore;
        const close = vi.spyOn(store, 'close');
        let finish!: () => void;
        retired.stop.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
        const stopping = bridge.stop();
        const firstStart = bridge.start();
        const secondStart = bridge.start();
        await Promise.resolve();
        expect(botInstances).toHaveLength(1);
        expect(close).not.toHaveBeenCalled();
        expect(wsRelay.listenerCount('message')).toBe(0);
        finish();
        await Promise.all([stopping, firstStart, secondStart]);
        expect(close).toHaveBeenCalledOnce();
        expect(botInstances).toHaveLength(2);
        expect(lastBot().opts.sessionDir).toBe(retired.opts.sessionDir);
        expect(wsRelay.listenerCount('message')).toBe(1);
        await bridge.stop();
    });

    it('waits for every earlier shutdown before the latest repair removes auth', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const auth = lastBot().opts.sessionDir;
        fs.mkdirSync(auth, { recursive: true });
        const credentials = path.join(auth, 'whatsapp.db');
        fs.writeFileSync(credentials, 'still-open');
        let finish!: () => void;
        lastBot().stop.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
        const firstRepair = bridge.reconnect();
        const secondRepair = bridge.reconnect();
        await Promise.resolve();
        await Promise.resolve();
        expect(botInstances).toHaveLength(1);
        expect(fs.readFileSync(credentials, 'utf8')).toBe('still-open');
        expect(opts.config.groupJid).toBe('group@g.us');
        finish();
        await Promise.all([firstRepair, secondRepair]);
        expect(botInstances).toHaveLength(2);
        expect(fs.existsSync(credentials)).toBe(false);
        expect(opts.config.groupJid).toBeUndefined();
        expect(wsRelay.listenerCount('message')).toBe(1);
        await bridge.stop();
    });

    it('lets shutdown cancel a start waiting for an earlier native owner', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        let finish!: () => void;
        lastBot().stop.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
        const firstStop = bridge.stop();
        const starting = bridge.start();
        const finalStop = bridge.stop();
        finish();
        await Promise.all([firstStop, starting, finalStop]);
        expect(botInstances).toHaveLength(1);
        expect((bridge as any).store).toBeNull();
        expect(wsRelay.listenerCount('message')).toBe(0);
    });

    it('keeps one store and listener when start supersedes a pending repair', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const store = (bridge as any).store;
        let finish!: () => void;
        lastBot().stop.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
        const repairing = bridge.reconnect();
        const starting = bridge.start();
        expect(wsRelay.listenerCount('message')).toBe(0);
        finish();
        await Promise.all([repairing, starting]);
        expect(botInstances).toHaveLength(2);
        expect((bridge as any).store).toBe(store);
        expect(opts.config.groupJid).toBe('group@g.us');
        expect(wsRelay.listenerCount('message')).toBe(1);
        const close = vi.spyOn(store, 'close');
        await bridge.stop();
        expect(close).toHaveBeenCalledOnce();
        expect(wsRelay.listenerCount('message')).toBe(0);
    });

    it('blocks replacement and auth removal after native shutdown fails', async () => {
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const auth = lastBot().opts.sessionDir;
        fs.mkdirSync(auth, { recursive: true });
        const credentials = path.join(auth, 'whatsapp.db');
        fs.writeFileSync(credentials, 'uncertain-owner');
        lastBot().stop.mockRejectedValue(new Error('shutdown failure'));
        await expect(bridge.stop()).rejects.toThrow('shutdown failure');
        await expect(bridge.start()).rejects.toThrow('shutdown failure');
        await expect(bridge.reconnect()).rejects.toThrow('shutdown failure');
        expect(botInstances).toHaveLength(1);
        expect(fs.readFileSync(credentials, 'utf8')).toBe('uncertain-owner');
        expect(opts.config.groupJid).toBe('group@g.us');
        expect((bridge as any).store).toBeNull();
    });

    it('isolates auth and persisted setup, preserves archives and Teams on repair and restart', async () => {
        const oldAuth = opts.config.sessionDir;
        fs.mkdirSync(oldAuth);
        fs.writeFileSync(path.join(oldAuth, 'creds.json'), 'archived-account');
        const configPath = path.join(tmpDir, 'config.yaml');
        const archived = { enabled: true, sessionDir: oldAuth, groupJid: 'archived@g.us' };
        const teams = { enabled: true, channelId: 'teams-channel' };
        fs.writeFileSync(configPath, yaml.dump({ messaging: { whatsapp: archived, teams } }));
        const oldConfigBytes = fs.readFileSync(configPath);
        const nativeAuth = path.join(tmpDir, 'messaging', 'whatsapp', 'native', 'auth');
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        try {
            expect(lastBot().opts.sessionDir).toBe(nativeAuth);
            expect(fs.readFileSync(configPath)).toEqual(oldConfigBytes);
            expect(bridge.getWhatsAppStatus()).toMatchObject({ status: 'qr-pending', qr: 'fresh-qr' });
            fs.mkdirSync(nativeAuth);
            fs.writeFileSync(path.join(nativeAuth, 'whatsapp.db'), 'fresh-account');
            await bridge.updateConfig({ groupJid: 'fresh@g.us', userName: 'Initial' });
            await bridge.updateConfig({ groupJid: undefined, userName: 'Fresh' });
            for (let restart = 0; restart < 2; restart++) {
                await bridge.stop();
                opts.config = resolveConfig({ serve: { dataDir: tmpDir } }).messaging.whatsapp;
                expect(opts.config).toMatchObject({ enabled: true, groupJid: 'fresh@g.us', userName: 'Fresh' });
                await bridge.start();
                expect(fs.readFileSync(path.join(nativeAuth, 'whatsapp.db'), 'utf8')).toBe('fresh-account');
            }
            await bridge.reconnect();
            expect(fs.existsSync(nativeAuth)).toBe(false);
            expect(resolveConfig({ serve: { dataDir: tmpDir } }).messaging.whatsapp.groupJid).toBeUndefined();
            expect(fs.readFileSync(path.join(oldAuth, 'creds.json'), 'utf8')).toBe('archived-account');
            const saved = yaml.load(fs.readFileSync(configPath, 'utf8')) as any;
            expect(saved.messaging.whatsapp).toEqual({ ...archived, native: { enabled: true, userName: 'Fresh' } });
            expect(saved.messaging.teams).toEqual(teams);
        } finally {
            await bridge.stop();
        }
    });

    it.each(['native', 'auth'])('refuses redirected %s storage before starting or repairing', async segment => {
        const bridge = new WhatsAppBridge(opts);
        const native = path.join(tmpDir, 'messaging', 'whatsapp', 'native');
        const target = path.join(tmpDir, 'unrelated-account');
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'keep'), 'unrelated');
        fs.mkdirSync(segment === 'native' ? path.dirname(native) : native, { recursive: true });
        const link = segment === 'native' ? native : path.join(native, 'auth');
        fs.symlinkSync(target, link, 'junction');
        await expect(bridge.start()).rejects.toThrow('native auth path');
        await expect(bridge.reconnect()).rejects.toThrow('native auth path');
        expect(botInstances).toHaveLength(0);
        expect(fs.readFileSync(path.join(target, 'keep'), 'utf8')).toBe('unrelated');
        fs.unlinkSync(link);
    });

    it('does not recreate a successful group when saving native setup fails', async () => {
        vi.useFakeTimers();
        opts.config.groupJid = undefined;
        fs.writeFileSync(path.join(tmpDir, 'config.yaml'), 'messaging: [broken');
        const bridge = new WhatsAppBridge(opts);
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await bridge.start();
            const createGroup = vi.fn().mockResolvedValue('created@g.us');
            (lastBot() as any).createGroup = createGroup;
            const ensure = (bridge as any).ensureGroup();
            await vi.advanceTimersByTimeAsync(60_000);
            await ensure;
            expect(createGroup).toHaveBeenCalledOnce();
            expect(opts.config.groupJid).toBe('created@g.us');
            await (bridge as any).ensureGroup();
            expect(createGroup).toHaveBeenCalledOnce();
            expect(error).toHaveBeenCalledWith('[whatsapp-bridge] Failed to persist created group:', expect.any(Error));
        } finally {
            await bridge.stop();
            vi.useRealTimers();
            error.mockRestore();
        }
    });

    it.each([
        new MessagingError('Timeout', 'Unknown', true),
        new MessagingError('Permission', 'Rejected', false),
        new Error('unstructured failure'),
        Object.assign(new Error('untrusted evidence'), { delivery: 'NotAttempted', retryable: true }),
    ])('does not replay unsafe group creation after reconnect, repair or restart (%s)', async failure => {
        opts.config.groupJid = undefined;
        let bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const first = lastBot() as any;
        first.createGroup.mockRejectedValue(failure);
        await (bridge as any).ensureGroup();
        expect(first.createGroup).toHaveBeenCalledOnce();
        for (let connect = 0; connect < 2; connect++) {
            first.opts.onStatusChange('connected');
            await (bridge as any).ensureGroup();
        }
        expect(first.createGroup).toHaveBeenCalledOnce();
        expect(bridge.getWhatsAppStatus().error).toContain('Select an existing WhatsApp group');
        await bridge.reconnect();
        const repaired = lastBot() as any;
        await (bridge as any).ensureGroup();
        expect(repaired.createGroup).not.toHaveBeenCalled();
        await bridge.stop();
        bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const restarted = lastBot() as any;
        await (bridge as any).ensureGroup();
        expect(restarted.createGroup).not.toHaveBeenCalled();
        await bridge.updateConfig({ groupJid: 'chosen@g.us' });
        expect(bridge.getWhatsAppStatus()).toMatchObject({ groupJid: 'chosen@g.us', error: null });
        await bridge.stop();
    });

    it.each(['NotAttempted', 'Rejected'] as const)('retries explicit safe %s failures after provider backoff', async delivery => {
        vi.useFakeTimers();
        opts.config.groupJid = undefined;
        const bridge = new WhatsAppBridge(opts);
        try {
            await bridge.start();
            const bot = lastBot() as any;
            bot.createGroup.mockRejectedValueOnce(new MessagingError('RateLimited', delivery, true, 20_000));
            const creating = (bridge as any).ensureGroup();
            await vi.advanceTimersByTimeAsync(19_999);
            expect(bot.createGroup).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(1);
            await creating;
            expect(bot.createGroup).toHaveBeenCalledTimes(2);
            expect(opts.config.groupJid).toBe('created@g.us');
            expect(resolveConfig({ serve: { dataDir: tmpDir } }).messaging.whatsapp.groupJid).toBe('created@g.us');
        } finally {
            await bridge.stop();
            vi.useRealTimers();
        }
    });

    it('bounds safe retries and coalesces repeated connected events', async () => {
        vi.useFakeTimers();
        opts.config.groupJid = undefined;
        const bridge = new WhatsAppBridge(opts);
        try {
            await bridge.start();
            const bot = lastBot() as any;
            bot.createGroup.mockRejectedValue(new MessagingError('Network', 'NotAttempted', true));
            bot.opts.onStatusChange('connected');
            bot.opts.onStatusChange('connected');
            await vi.advanceTimersByTimeAsync(60_000);
            expect(bot.createGroup).toHaveBeenCalledTimes(3);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            await bridge.stop();
            vi.useRealTimers();
        }
    });

    it('blocks replay after a successful creation whose config save failed, including a new bridge', async () => {
        opts.config.groupJid = undefined;
        let bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const persist = vi.spyOn(bridge as any, 'persistWhatsAppConfig').mockRejectedValue(new Error('disk unavailable'));
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await (bridge as any).ensureGroup();
            expect((lastBot() as any).createGroup).toHaveBeenCalledOnce();
            expect(opts.config.groupJid).toBe('created@g.us');
            await bridge.stop();
            opts.config.groupJid = undefined;
            bridge = new WhatsAppBridge(opts);
            await bridge.start();
            await (bridge as any).ensureGroup();
            expect((lastBot() as any).createGroup).not.toHaveBeenCalled();
            expect(bridge.getWhatsAppStatus().error).toContain('Select an existing WhatsApp group');
        } finally {
            persist.mockRestore();
            error.mockRestore();
            await bridge.stop();
        }
    });

    it('cancels group backoff on shutdown and ignores retired connect callbacks', async () => {
        vi.useFakeTimers();
        opts.config.groupJid = undefined;
        const bridge = new WhatsAppBridge(opts);
        try {
            await bridge.start();
            const bot = lastBot() as any;
            bot.createGroup.mockRejectedValue(new MessagingError('Disconnected', 'NotAttempted', true));
            const creating = (bridge as any).ensureGroup();
            await vi.advanceTimersByTimeAsync(0);
            await bridge.stop();
            await creating;
            expect(vi.getTimerCount()).toBe(0);
            await bridge.start();
            bot.opts.onStatusChange('connected');
            await vi.advanceTimersByTimeAsync(60_000);
            expect((lastBot() as any).createGroup).not.toHaveBeenCalled();
            expect(bot.createGroup).toHaveBeenCalledOnce();
        } finally {
            await bridge.stop();
            vi.useRealTimers();
        }
    });

    it('revokes pending group requests and prevents stale success from replacing selected setup', async () => {
        opts.config.groupJid = undefined;
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const bot = lastBot() as any;
        let complete!: (jid: string) => void;
        bot.createGroup.mockImplementation(() => new Promise<string>(resolve => { complete = resolve; }));
        const creating = (bridge as any).ensureGroup();
        const signal = bot.createGroup.mock.calls[0][1].signal as AbortSignal;
        await bridge.stop();
        expect(signal.aborted).toBe(true);
        await bridge.start();
        await bridge.updateConfig({ groupJid: 'selected@g.us' });
        complete('stale@g.us');
        await creating;
        expect(opts.config.groupJid).toBe('selected@g.us');
        expect(resolveConfig({ serve: { dataDir: tmpDir } }).messaging.whatsapp.groupJid).toBe('selected@g.us');
        await bridge.stop();
    });

    it('keeps a selected destination when group creation settles in the same lifetime', async () => {
        opts.config.groupJid = undefined;
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        let complete!: (jid: string) => void;
        (lastBot() as any).createGroup.mockImplementation(() => new Promise<string>(resolve => { complete = resolve; }));
        const creating = (bridge as any).ensureGroup();
        await bridge.updateConfig({ groupJid: 'selected@g.us' });
        complete('unselected@g.us');
        await creating;
        expect(opts.config.groupJid).toBe('selected@g.us');
        await bridge.stop();
    });

    it('does not dispatch if durable group admission fails', async () => {
        opts.config.groupJid = undefined;
        const bridge = new WhatsAppBridge(opts);
        await bridge.start();
        const claim = vi.spyOn(MessagingStore.prototype, 'claimGroupCreation').mockImplementation(() => {
            throw new Error('storage unavailable');
        });
        try {
            await (bridge as any).ensureGroup();
            expect((lastBot() as any).createGroup).not.toHaveBeenCalled();
        } finally {
            claim.mockRestore();
            await bridge.stop();
        }
    });

    it('does not publish settings or overwrite malformed saved configuration', async () => {
        fs.writeFileSync(path.join(tmpDir, 'config.yaml'), 'messaging: [broken');
        const bridge = new WhatsAppBridge(opts);
        await expect(bridge.updateConfig({ groupJid: 'fresh@g.us' })).rejects.toThrow();
        expect(opts.config.groupJid).toBe('group@g.us');
        expect(fs.readFileSync(path.join(tmpDir, 'config.yaml'), 'utf8')).toBe('messaging: [broken');
    });

    it('ignores archived bindings and global selection, then keeps fresh selection on restart', async () => {
        const archived = new MessagingStore(tmpDir);
        archived.bindMessage('old-quote', 'old-process', 'agent-a', 'old', 'ws-old');
        archived.setGlobalSession('group@g.us', 'old-global', 'agent-a');
        archived.setWatermark('old-process', 8);
        archived.close();
        const archivePath = path.join(tmpDir, 'messaging.db');
        const archiveBytes = fs.readFileSync(archivePath);
        const fetchSpy = spyFetch();
        const bridge = new WhatsAppBridge(opts);
        try {
            await bridge.start();
            fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ chat: { id: 'fresh-global' } })));
            await lastBot().opts.onMessage({
                senderJid: 'group@g.us', messageId: 'fresh-inbound',
                text: '[global] Fresh setup', quotedMessageId: 'old-quote',
            });
            expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
                'http://localhost:4000/rpc/coc.v1.ChatService/CreateChat',
                expect.objectContaining({ body: JSON.stringify({
                        task: { type: 'chat', payload: { workspaceId: 'ws-global', prompt: 'Fresh setup', mode: 'ask' } },
                    }) }),
            );
            for (let restart = 0; restart < 2; restart++) {
                await bridge.stop();
                await bridge.start();
                fetchSpy.mockClear().mockResolvedValueOnce(new Response('{}'));
                await lastBot().opts.onMessage({
                    senderJid: 'group@g.us', messageId: `restart-${restart}`, text: '[global] Continue',
                });
                expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
                    'http://localhost:4000/rpc/coc.v1.ChatService/SendMessage',
                    expect.objectContaining({ method: 'POST', body: expect.stringContaining('"chatId":"fresh-global"') }),
                );
            }
            expect(fs.readFileSync(archivePath)).toEqual(archiveBytes);
        } finally {
            await bridge.stop();
            fetchSpy.mockRestore();
        }
    });

    describe('outbound (CoC → WA)', () => {
        function update(workspaceId = 'ws-a', agentId = 'agent-a') {
            return {
                agentId, agentName: agentId,
                data: JSON.stringify({ type: 'process-updated', process: {
                    id: 'same-process', workspaceId, workspaceName: workspaceId, status: 'running',
                } }),
            };
        }

        function turns() {
            return new Response(JSON.stringify({ process: { conversationTurns: [
                { role: 'assistant', content: 'Reply' },
            ] } }));
        }

        it('rejects a delayed fetch after account replacement and blocks subsequent outbound reads', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();
            let finish!: (response: Response) => void;
            const fetchSpy = spyFetch().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
            try {
                const pending = (bridge as any).onWsMessage(update());
                (lastBot() as any).getMirrorAccountKey.mockReturnValue('account-two');
                finish(turns());
                await pending;
                await (bridge as any).onWsMessage(update('ws-b'));
                expect(fetchSpy).toHaveBeenCalledOnce();
                expect(lastBot().send).not.toHaveBeenCalled();
                expect((bridge as any).store.getWatermark(JSON.stringify(['agent-a', 'ws-a', 'same-process']))).toBe(0);
                expect(bridge.getWhatsAppStatus().error).toContain('Re-pair the original account');
            } finally {
                await bridge.stop();
                fetchSpy.mockRestore();
            }
        });

        it('keeps equal process IDs independent across agents and repositories', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();
            const fetchSpy = spyFetch().mockImplementation(async () => turns());
            opts.tunnelBridge.getLocalUrl = vi.fn().mockReturnValue('http://agent');
            await Promise.all([
                (bridge as any).onWsMessage(update('ws-a')),
                (bridge as any).onWsMessage(update('ws-b')),
                (bridge as any).onWsMessage(update('ws-a', 'agent-b')),
            ]);
            expect(lastBot().send).toHaveBeenCalledTimes(3);
            await (bridge as any).onWsMessage(update('ws-a'));
            expect(lastBot().send).toHaveBeenCalledTimes(3);
            await bridge.stop();
            fetchSpy.mockRestore();
        });

        it.each(['confirmed', 'unknown'])('does not replay a %s send when watermark persistence fails or after restart', async outcome => {
            let bridge = new WhatsAppBridge(opts);
            await bridge.start();
            const fetchSpy = spyFetch().mockImplementation(async () => turns());
            if (outcome === 'unknown') lastBot().send.mockRejectedValue(new Error('unknown delivery'));
            const watermark = vi.spyOn((bridge as any).store, 'setWatermark').mockImplementation(() => {
                throw new Error('disk failure');
            });
            await (bridge as any).onWsMessage(update());
            expect(lastBot().send).toHaveBeenCalledOnce();
            watermark.mockRestore();
            await bridge.stop();
            bridge = new WhatsAppBridge(opts);
            await bridge.start();
            await (bridge as any).onWsMessage(update());
            expect(lastBot().send).not.toHaveBeenCalled();
            await bridge.stop();
            fetchSpy.mockRestore();
        });

        it('does not dispatch if durable admission cannot be stored', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();
            const fetchSpy = spyFetch().mockImplementation(async () => turns());
            vi.spyOn((bridge as any).store, 'claimWhatsAppDelivery').mockImplementation(() => {
                throw new Error('disk unavailable');
            });
            await (bridge as any).onWsMessage(update());
            expect(lastBot().send).not.toHaveBeenCalled();
            await bridge.stop();
            fetchSpy.mockRestore();
        });

        it.each(['stop', 'reconnect'] as const)('revokes outbound fetches on %s', async action => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();
            let finish!: (response: Response) => void;
            const fetchSpy = spyFetch().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
            const oldBot = lastBot();
            const pending = (bridge as any).onWsMessage(update());
            const signal = (fetchSpy.mock.calls[0][1] as RequestInit).signal!;
            await bridge[action]();
            expect(signal.aborted).toBe(true);
            finish(turns()); // A transport ignoring abort still cannot dispatch into the new bot.
            await pending;
            expect(oldBot.send).not.toHaveBeenCalled();
            expect(lastBot().send).not.toHaveBeenCalled();
            if (action === 'reconnect') await bridge.stop();
            fetchSpy.mockRestore();
        });

        it('pins the group and quote ownership while selection changes during fetch', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();
            let finish!: (response: Response) => void;
            const fetchSpy = spyFetch().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
            const pending = (bridge as any).onWsMessage(update('ws-original'));
            await bridge.updateConfig({ groupJid: 'replacement@g.us' });
            finish(turns());
            await pending;
            expect(lastBot().send).toHaveBeenCalledWith('group@g.us', expect.any(String), undefined,
                { signal: expect.any(AbortSignal) });
            expect((bridge as any).store.lookupMessage('wamid.out-001')).toMatchObject({
                workspaceId: 'ws-original', agentId: 'agent-a', processId: 'same-process',
            });
            await bridge.stop();
            fetchSpy.mockRestore();
        });

        it('stops chunk dispatch after shutdown with a send in flight and never replays its claim', async () => {
            let bridge = new WhatsAppBridge(opts);
            await bridge.start();
            const fetchSpy = spyFetch().mockImplementation(async () => new Response(JSON.stringify({
                process: { conversationTurns: [{ role: 'assistant', content: 'x'.repeat(12000) }] },
            })));
            let finish!: (id: string) => void;
            const bot = lastBot();
            bot.send.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
            const pending = (bridge as any).onWsMessage(update());
            await vi.waitFor(() => expect(bot.send).toHaveBeenCalledOnce());
            const signal = bot.send.mock.calls[0][3].signal;
            await bridge.stop();
            expect(signal.aborted).toBe(true);
            finish('late-receipt');
            await pending;
            opts.config.groupJid = 'replacement@g.us';
            expect(bot.send).toHaveBeenCalledOnce();
            bridge = new WhatsAppBridge(opts);
            await bridge.start();
            await (bridge as any).onWsMessage(update());
            // Only the chunks that were never attempted may be sent.
            expect(lastBot().send).toHaveBeenCalledTimes(2);
            for (const call of lastBot().send.mock.calls) expect(call[0]).toBe('group@g.us');
            await bridge.stop();
            fetchSpy.mockRestore();
        });

        it('should forward new turns with structured format', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            const fetchSpy = spyFetch().mockResolvedValueOnce(
                new Response(JSON.stringify({
                    process: {
                        id: 'proc-001',
                        workspaceId: 'ws-frontend',
                        title: 'Fix bug XYZ',
                        conversationTurns: [
                            { role: 'user', content: 'Fix the bug' },
                            { role: 'assistant', content: 'Fixed the bug on line 42' },
                        ],
                    },
                }))
            );

            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-updated',
                process: { id: 'proc-001', workspaceId: 'ws-frontend', workspaceName: 'frontend', status: 'completed' },
            });
            await new Promise(r => setTimeout(r, 50));

            expect(fetchSpy).toHaveBeenCalledWith(
                'http://localhost:4000/api/processes/proc-001?workspaceId=ws-frontend',
                { signal: expect.any(AbortSignal) },
            );
            expect(lastBot().send).toHaveBeenCalledTimes(2);
            // User turn — shows configured userName
            expect(lastBot().send).toHaveBeenCalledWith(
                'group@g.us',
                '*CoC*\nAgent: Agent-A\nRepo: frontend\nTitle: Fix bug XYZ\n\n*Message:*\nFix the bug',
                undefined, { signal: expect.any(AbortSignal) },
            );
            // Assistant turn — shows "CoC Agent"
            expect(lastBot().send).toHaveBeenCalledWith(
                'group@g.us',
                '*CoC Agent*\nAgent: Agent-A\nRepo: frontend\nTitle: Fix bug XYZ\n\n*Message:*\nFixed the bug on line 42',
                undefined, { signal: expect.any(AbortSignal) },
            );

            fetchSpy.mockRestore();
            await bridge.stop();
        });

        it('should show "You" when userName is not set', async () => {
            opts.config.userName = '';
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            spyFetch().mockResolvedValueOnce(
                new Response(JSON.stringify({
                    process: {
                        conversationTurns: [
                            { role: 'user', content: 'Hello' },
                        ],
                    },
                }))
            );

            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-updated',
                process: { id: 'proc-noname', workspaceId: 'ws-test', workspaceName: 'test', status: 'completed' },
            });
            await new Promise(r => setTimeout(r, 50));

            expect(lastBot().send).toHaveBeenCalledWith(
                'group@g.us',
                '*You*\nAgent: Agent-A\nRepo: test\n\n*Message:*\nHello',
                undefined, { signal: expect.any(AbortSignal) },
            );

            vi.restoreAllMocks();
            await bridge.stop();
        });

        it('should omit title when not available', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            spyFetch().mockResolvedValueOnce(
                new Response(JSON.stringify({
                    process: {
                        conversationTurns: [
                            { role: 'assistant', content: 'Done' },
                        ],
                    },
                }))
            );

            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-updated',
                process: { id: 'proc-notitle', workspaceId: 'ws-test', workspaceName: 'test', status: 'completed' },
            });
            await new Promise(r => setTimeout(r, 50));

            expect(lastBot().send).toHaveBeenCalledWith(
                'group@g.us',
                '*CoC Agent*\nAgent: Agent-A\nRepo: test\n\n*Message:*\nDone',
                undefined, { signal: expect.any(AbortSignal) },
            );

            vi.restoreAllMocks();
            await bridge.stop();
        });

        it('should skip non process-updated events', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-added',
                process: { id: 'proc-001', status: 'queued' },
            });
            await new Promise(r => setTimeout(r, 10));

            expect(lastBot().send).not.toHaveBeenCalled();
            await bridge.stop();
        });

        it('should skip when no groupJid configured', async () => {
            opts.config.groupJid = undefined;
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-updated',
                process: { id: 'proc-001', status: 'completed', workspaceId: 'ws-test' },
            });
            await new Promise(r => setTimeout(r, 10));

            expect(lastBot().send).not.toHaveBeenCalled();
            await bridge.stop();
        });

        it('should skip invalid JSON data', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            wsRelay.emit('message', {
                agentId: 'agent-a',
                agentName: 'Agent-A',
                data: 'not json',
            });
            await new Promise(r => setTimeout(r, 10));

            expect(lastBot().send).not.toHaveBeenCalled();
            await bridge.stop();
        });

        it('should only send new turns on subsequent updates', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            // First update: 2 turns
            spyFetch().mockResolvedValueOnce(
                new Response(JSON.stringify({
                    process: {
                        conversationTurns: [
                            { role: 'user', content: 'Hello' },
                            { role: 'assistant', content: 'Hi there' },
                        ],
                    },
                }))
            );
            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-updated',
                process: { id: 'proc-002', workspaceId: 'ws-test', workspaceName: 'test', status: 'running' },
            });
            await new Promise(r => setTimeout(r, 50));
            expect(lastBot().send).toHaveBeenCalledTimes(2);

            lastBot().send.mockClear();

            // Second update: 4 turns (2 new — user + assistant)
            spyFetch().mockResolvedValueOnce(
                new Response(JSON.stringify({
                    process: {
                        conversationTurns: [
                            { role: 'user', content: 'Hello' },
                            { role: 'assistant', content: 'Hi there' },
                            { role: 'user', content: 'One more thing' },
                            { role: 'assistant', content: 'Sure, here it is' },
                        ],
                    },
                }))
            );
            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-updated',
                process: { id: 'proc-002', workspaceId: 'ws-test', workspaceName: 'test', status: 'running' },
            });
            await new Promise(r => setTimeout(r, 50));
            expect(lastBot().send).toHaveBeenCalledTimes(2);

            vi.restoreAllMocks();
            await bridge.stop();
        });
    });

    describe('inbound (WA → CoC)', () => {
        it.each(['stop', 'reconnect'] as const)('revokes pending global creation and retired callbacks on %s', async action => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();
            const retired = lastBot();
            const store = (bridge as any).store as MessagingStore;
            const save = vi.spyOn(store, 'setGlobalSession');
            let finish!: (value: { id: string }) => void;
            const fetchSpy = spyFetch().mockResolvedValue({
                ok: true, json: () => new Promise(resolve => { finish = resolve; }),
            } as any);
            try {
                const pending = retired.opts.onMessage({ senderJid: 'group@g.us', text: '[global] old', messageId: 'old' });
                await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
                const signal = fetchSpy.mock.calls[0][1]?.signal as AbortSignal;
                await bridge[action]();
                expect(signal.aborted).toBe(true);
                if (action === 'stop') await bridge.start();
                await bridge.updateConfig({ groupJid: 'group@g.us' });
                finish({ id: 'retired-process' });
                await expect(pending).resolves.toBeUndefined();
                expect(save).not.toHaveBeenCalled();
                expect((bridge as any).store.getGlobalSession('group@g.us')).toBeNull();
                await retired.opts.onMessage({ senderJid: 'group@g.us', text: 'stale callback', messageId: 'stale' });
                retired.opts.onStatusChange('connected');
                expect(fetchSpy).toHaveBeenCalledOnce();
                fetchSpy.mockResolvedValue(new Response(JSON.stringify({ chat: { id: 'fresh-process' } })));
                await lastBot().opts.onMessage({ senderJid: 'group@g.us', text: 'fresh', messageId: 'fresh' });
                expect((bridge as any).store.getGlobalSession('group@g.us').processId).toBe('fresh-process');
            } finally {
                await bridge.stop();
                fetchSpy.mockRestore();
            }
        });

        it.each(['stop', 'reconnect'] as const)('aborts accepted replies on %s without changing their repository', async action => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();
            const store = (bridge as any).store as MessagingStore;
            store.bindMessage('quote-a', 'process-a', 'agent-a', 'A', 'repo-a');
            store.bindMessage('quote-b', 'process-b', 'agent-a', 'B', 'repo-b');
            let finish!: (value: Response) => void;
            const fetchSpy = spyFetch().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
            try {
                const pending = lastBot().opts.onMessage({ senderJid: 'group@g.us', text: 'reply', messageId: 'reply', quotedMessageId: 'quote-a' });
                expect(fetchSpy.mock.calls[0][0]).toBe('http://localhost:4000/rpc/coc.v1.ChatService/SendMessage');
                expect(fetchSpy.mock.calls[0][1]?.body).toContain('"workspaceId":"repo-a"');
                const signal = fetchSpy.mock.calls[0][1]?.signal as AbortSignal;
                await bridge.updateConfig({ groupJid: 'replacement@g.us' });
                await bridge[action]();
                expect(signal.aborted).toBe(true);
                finish(new Response('{}'));
                await pending;
                expect(fetchSpy).toHaveBeenCalledOnce();
            } finally {
                await bridge.stop();
                fetchSpy.mockRestore();
            }
        });

        it.each([
            new Response(JSON.stringify({ chat: { id: 'error-process' } }), { status: 503 }),
            new Response('{}'),
            new Response(JSON.stringify({ chat: { id: '' } })),
        ])('contains failed queue admission without persisting an invalid session', async response => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();
            const fetchSpy = spyFetch().mockResolvedValue(response);
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                await expect(lastBot().opts.onMessage({ senderJid: 'group@g.us', text: 'new chat', messageId: 'new' })).resolves.toBeUndefined();
                expect((bridge as any).store.getGlobalSession('group@g.us')).toBeNull();
                expect(fetchSpy).toHaveBeenCalledOnce();
                expect(error).toHaveBeenCalled();
            } finally {
                await bridge.stop();
                fetchSpy.mockRestore();
                error.mockRestore();
            }
        });

        it('should ignore messages from non-configured groups', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            const fetchSpy = spyFetch();

            await lastBot().opts.onMessage({
                senderJid: 'other-group@g.us',
                messageId: 'wamid.in-other',
                text: 'Should be ignored',
            });

            expect(fetchSpy).not.toHaveBeenCalled();
            fetchSpy.mockRestore();
            await bridge.stop();
        });

        it('should create global session for plain messages', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            const fetchSpy = spyFetch()
                .mockResolvedValueOnce(new Response(JSON.stringify({ chat: { id: 'proc-global-001' } })));

            await lastBot().opts.onMessage({
                senderJid: 'group@g.us',
                messageId: 'wamid.in-002',
                text: 'What is the status?',
            });

            expect(fetchSpy).toHaveBeenCalledWith(
                'http://localhost:4000/rpc/coc.v1.ChatService/CreateChat',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({
                        task: { type: 'chat', payload: { workspaceId: 'ws-global', prompt: 'What is the status?', mode: 'ask' } },
                    }),
                }),
            );

            fetchSpy.mockRestore();
            await bridge.stop();
        });

        it('should send follow-up when replying to a bound message', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            // First: outbound message creates a binding
            spyFetch().mockResolvedValueOnce(
                new Response(JSON.stringify({
                    process: {
                        conversationTurns: [
                            { role: 'assistant', content: 'Task done' },
                        ],
                    },
                }))
            );
            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-updated',
                process: { id: 'proc-reply-001', workspaceId: 'ws-myrepo', workspaceName: 'myrepo', status: 'completed' },
            });
            await new Promise(r => setTimeout(r, 50));
            expect(lastBot().send).toHaveBeenCalledTimes(1);

            const fetchSpy = spyFetch().mockResolvedValueOnce(new Response('{}'));

            // Now reply to that WA message
            await lastBot().opts.onMessage({
                senderJid: 'group@g.us',
                messageId: 'wamid.in-reply',
                text: 'Can you also fix the tests?',
                quotedMessageId: 'wamid.out-001',
            });

            expect(fetchSpy).toHaveBeenCalledWith(
                'http://localhost:4000/rpc/coc.v1.ChatService/SendMessage',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({ chatId: 'proc-reply-001', text: 'Can you also fix the tests?', workspaceId: 'ws-myrepo', deliveryOnly: true }),
                }),
            );

            fetchSpy.mockRestore();
            await bridge.stop();
        });

        it('should fall back to global session for unknown quoted message', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            const fetchSpy = spyFetch()
                .mockResolvedValueOnce(new Response(JSON.stringify({ chat: { id: 'proc-fallback' } })));

            await lastBot().opts.onMessage({
                senderJid: 'group@g.us',
                messageId: 'wamid.in-005',
                text: 'Reply to unknown',
                quotedMessageId: 'wamid.unknown-999',
            });

            // Should create a new chat (global session) since quoted message not found
            expect(fetchSpy).toHaveBeenCalledWith(
                'http://localhost:4000/rpc/coc.v1.ChatService/CreateChat',
                expect.objectContaining({ method: 'POST' }),
            );

            fetchSpy.mockRestore();
            await bridge.stop();
        });

        it('should continue last active session for plain messages when outbound exists', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            // Create an outbound message binding first
            spyFetch().mockResolvedValueOnce(
                new Response(JSON.stringify({
                    process: {
                        conversationTurns: [
                            { role: 'assistant', content: 'Done' },
                        ],
                    },
                }))
            );
            emitProcessUpdate(wsRelay, 'agent-a', 'Agent-A', {
                type: 'process-updated',
                process: { id: 'proc-last-001', workspaceId: 'ws-repo', workspaceName: 'repo', status: 'completed' },
            });
            await new Promise(r => setTimeout(r, 50));

            const fetchSpy = spyFetch().mockResolvedValueOnce(new Response('{}'));

            // Plain message (no reply, no [global]) → should follow-up to last session
            await lastBot().opts.onMessage({
                senderJid: 'group@g.us',
                messageId: 'wamid.in-plain',
                text: 'Any updates?',
            });

            expect(fetchSpy).toHaveBeenCalledWith(
                'http://localhost:4000/rpc/coc.v1.ChatService/SendMessage',
                expect.objectContaining({
                    method: 'POST',
                    body: expect.stringMatching(/^\{"chatId":"proc-last-001","text":"Any updates\?"/),
                }),
            );

            fetchSpy.mockRestore();
            await bridge.stop();
        });

        it('should use global session when message starts with [global]', async () => {
            const bridge = new WhatsAppBridge(opts);
            await bridge.start();

            const fetchSpy = spyFetch()
                .mockResolvedValueOnce(new Response(JSON.stringify({ chat: { id: 'proc-global-new' } })));

            await lastBot().opts.onMessage({
                senderJid: 'group@g.us',
                messageId: 'wamid.in-global',
                text: '[global] Start a new task',
            });

            // Should create a new chat via queue with the stripped text
            expect(fetchSpy).toHaveBeenCalledWith(
                'http://localhost:4000/rpc/coc.v1.ChatService/CreateChat',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({
                        task: { type: 'chat', payload: { workspaceId: 'ws-global', prompt: 'Start a new task', mode: 'ask' } },
                    }),
                }),
            );

            fetchSpy.mockRestore();
            await bridge.stop();
        });
    });
});
