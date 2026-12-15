import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../../src/server/index';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { WhatsAppBindings, WhatsAppBindingReleaseError } from '../../../src/server/messaging/whatsapp-bindings';
import { WhatsAppCommandRouter } from '../../../src/server/messaging/whatsapp-command-router';
import { WhatsAppAnswerRelay } from '../../../src/server/messaging/whatsapp-answer-relay';
import { WhatsAppMessagingManager } from '../../../src/server/messaging/whatsapp-messaging-manager';

describe('disabled WhatsApp server startup', () => {
    it.each(['enabled', 'corrupt'])('starts with %s archived setup, serves fresh status, and shuts down without opening native auth', { timeout: 20_000 }, async saved => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-disabled-startup-'));
        const config = path.join(dataDir, 'messaging', 'whatsapp', 'config.json');
        const contents = saved === 'enabled'
            ? JSON.stringify({ enabled: true, deviceName: 'Old device', groupJid: 'old@g.us', groupName: 'Old group' })
            : '{invalid';
        fs.mkdirSync(path.dirname(config), { recursive: true });
        fs.writeFileSync(config, contents);
        const { service } = createMockSDKService();
        let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;
        try {
            server = await createExecutionServer({
                store: new SqliteProcessStore({ dbPath: ':memory:' }), dataDir, port: 0,
                host: '127.0.0.1', aiService: service,
            });
            const response = await fetch(`${server.url}/rpc/coc.v1.MessagingService/GetMessagingConnection`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'MESSAGING_PROVIDER_WHATSAPP' }),
            });
            expect(response.status).toBe(200);
            expect((await response.json()).status).toMatchObject({ enabled: false, status: 'disconnected', qr: null, groupJid: null });
            expect(fs.readFileSync(config, 'utf8')).toBe(contents);
            expect(fs.existsSync(path.join(dataDir, 'messaging', 'whatsapp', 'native', 'auth'))).toBe(false);
            expect(fs.existsSync(path.join(dataDir, 'messaging', 'whatsapp', 'auth'))).toBe(false);
        } finally {
            await server?.close();
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    it('isolates release retry errors in production inbound/reconnect handlers without hiding corrupt files', { timeout: 20_000 }, async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-release-startup-'));
        const { service } = createMockSDKService();
        const restore = vi.spyOn(WhatsAppBindings.prototype, 'restore')
            .mockRejectedValue(new WhatsAppBindingReleaseError([new Error('release retry rejected')]));
        const handle = vi.spyOn(WhatsAppCommandRouter.prototype, 'handle').mockResolvedValue(undefined);
        const reconcile = vi.spyOn(WhatsAppAnswerRelay.prototype, 'reconnected').mockResolvedValue(undefined);
        const messageHandler = vi.spyOn(WhatsAppMessagingManager.prototype, 'setMessageHandler');
        const connectedHandler = vi.spyOn(WhatsAppMessagingManager.prototype, 'setConnectedHandler');
        const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
        let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;
        try {
            server = await createExecutionServer({
                store: new SqliteProcessStore({ dbPath: ':memory:' }), dataDir, port: 0,
                host: '127.0.0.1', aiService: service,
            });
            const message = { chatJid: 'test-group@g.us', senderJid: 'test-group@g.us',
                fromMe: true, messageId: 'unrelated-message', text: 'question' };
            const inbound = messageHandler.mock.calls[0][0];
            const reconnected = connectedHandler.mock.calls[0][0];
            await inbound(message);
            expect(handle).toHaveBeenCalledWith(message);
            await reconnected();
            expect(reconcile).toHaveBeenCalledOnce();
            expect(diagnostic).toHaveBeenCalledWith('[whatsapp-messaging] Binding release reconciliation failed');
            handle.mockClear();
            restore.mockRejectedValueOnce(new Error('corrupt receipt file'));
            await expect(inbound(message)).rejects.toThrow('corrupt receipt file');
            expect(handle).not.toHaveBeenCalled();
            expect(fs.existsSync(path.join(dataDir, 'messaging', 'whatsapp', 'auth'))).toBe(false);
        } finally {
            await server?.close();
            fs.rmSync(dataDir, { recursive: true, force: true });
            vi.restoreAllMocks();
        }
    });
});
