/**
 * The WhatsApp messaging manager and the typed connection operations
 * MessagingService calls (rpc/messaging-connections.ts). Failures are
 * {@link APIError}s carrying the HTTP-style status the RPC layer maps.
 */
import { storeOwner } from '@plusplusoneplusplus/coc-native';
import { APIError } from '../errors';
import { FrontWhatsApp } from './front-whatsapp';
import { WhatsAppMessagingManager, type WhatsAppConnection, type WhatsAppMessagingConfig } from './whatsapp-messaging-manager';

export interface WhatsAppMessagingOps {
    getStatus(): ReturnType<WhatsAppMessagingManager['getStatus']>;
    updateConfig(body: Record<string, unknown>): Promise<{ ok: true }>;
    reconnect(body?: Record<string, unknown>): Promise<{ ok: true; status: ReturnType<WhatsAppMessagingManager['getStatus']> }>;
    listGroups(): Promise<{ groups: Awaited<ReturnType<WhatsAppMessagingManager['listGroups']>> }>;
    createGroup(body: Record<string, unknown>): ReturnType<WhatsAppMessagingManager['createGroup']>;
}

export interface WhatsAppMessaging {
    manager: WhatsAppConnection;
    ops: WhatsAppMessagingOps;
}

export function createWhatsAppMessaging(
    options: { dataDir: string; manager?: WhatsAppConnection },
): WhatsAppMessaging {
    const manager = options.manager ?? new (storeOwner('whatsapp') === 'server' ? FrontWhatsApp : WhatsAppMessagingManager)(options.dataDir);
    const requireEnabled = () => {
        if (!manager.getStatus().enabled) throw new APIError(409, 'WhatsApp not enabled');
    };
    const ops: WhatsAppMessagingOps = {
        getStatus: () => manager.getStatus(),

        async updateConfig(body) {
            const fields = Object.keys(body);
            if (!fields.length || fields.some(field => !['enabled', 'deviceName', 'groupJid', 'groupName'].includes(field))
                || (body.enabled !== undefined && typeof body.enabled !== 'boolean')
                || (body.deviceName !== undefined && (typeof body.deviceName !== 'string' || !body.deviceName.trim() || body.deviceName.length > 100))
                || (body.groupJid !== undefined && body.groupJid !== null && (typeof body.groupJid !== 'string' || !/^[^@\s]+@g\.us$/.test(body.groupJid)))
                || (body.groupName !== undefined && body.groupName !== null && (typeof body.groupName !== 'string' || !body.groupName.trim() || body.groupName.length > 100))) {
                throw new APIError(400, 'Invalid WhatsApp configuration');
            }
            try {
                await manager.updateConfig(body as Partial<WhatsAppMessagingConfig>);
                return { ok: true };
            } catch (error) {
                console.error('[whatsapp-messaging] Failed to save settings:', error);
                throw manager.getStatus().error
                    ? new APIError(503, 'WhatsApp connection failed')
                    : new APIError(500, 'Could not save WhatsApp configuration');
            }
        },

        async reconnect(body = {}) {
            if (Object.keys(body).some(field => field !== 'repair') || (body.repair !== undefined && typeof body.repair !== 'boolean')) {
                throw new APIError(400, 'Invalid WhatsApp reconnect request');
            }
            requireEnabled();
            try {
                await manager.connect(body.repair === true);
                return { ok: true, status: manager.getStatus() };
            } catch (error) {
                console.error('[whatsapp-messaging] Failed to reconnect:', error);
                throw new APIError(503, 'WhatsApp connection failed');
            }
        },

        async listGroups() {
            requireEnabled();
            try {
                return { groups: await manager.listGroups() };
            } catch (error) {
                console.error('[whatsapp-messaging] Failed to list groups:', error);
                throw new APIError(503, 'WhatsApp channel is unavailable');
            }
        },

        async createGroup(body) {
            if (Object.keys(body).length !== 1 || typeof body.name !== 'string'
                || !body.name.trim() || body.name.length > 100) {
                throw new APIError(400, 'Provide a WhatsApp group name');
            }
            requireEnabled();
            try {
                return await manager.createGroup(body.name.trim());
            } catch (error) {
                console.error('[whatsapp-messaging] Failed to create group:', error);
                throw new APIError(503, 'WhatsApp group creation failed');
            }
        },
    };
    return { manager, ops };
}
