/**
 * WhatsAppBridge — glue between WS relay / agent proxy and WhatsAppBot.
 *
 * Only imported via dynamic import when resolved native WhatsApp setup is enabled.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as jsYaml from 'js-yaml';
import { MessagingError } from '@plusplusoneplusplus/coc-native';
import type { InboundWAMessage, BotStatus } from '@plusplusoneplusplus/coc-connector/whatsapp';
import { WhatsAppBot, formatWhatsAppOutbound, chunkWhatsAppText, stripWhatsAppGlobalPrefix } from '@plusplusoneplusplus/coc-connector/whatsapp';
import type { WebSocketRelay, WSRelayMessage } from '../proxy/ws-relay';
import type { AgentStore } from '../store/agent-store';
import type { TunnelBridge } from '../proxy/tunnel-bridge';
import type { ResolvedWhatsAppConfig } from '../config';
import { MessagingStore } from './messaging-store';
import { agentChatReadsAt } from './agent-chat-reads';
import { listAgentWorkspaces } from '../proxy/agent-workspace-list';

export interface WhatsAppBridgeOptions {
    config: ResolvedWhatsAppConfig;
    dataDir: string;
    wsRelay: WebSocketRelay;
    agentStore: AgentStore;
    tunnelBridge: TunnelBridge;
}

export interface WhatsAppStatus {
    enabled: boolean;
    status: BotStatus;
    qr: string | null;
    error: string | null;
    groupJid?: string;
    userName: string;
}

export class WhatsAppBridge {
    private store: MessagingStore | null = null;
    private bot: WhatsAppBot | null = null;
    private wsHandler: ((msg: WSRelayMessage) => void) | null = null;
    private groupCreation: AbortController | null = null;
    private outboundLifetime = new AbortController();
    private lifecycleVersion = 0;
    private accountError: string | null = null;
    private nativeCleanup: Promise<void> | null = null;
    private _processingLocks = new Set<string>();
    private _workspaceNameCache = new Map<string, string>();

    constructor(private opts: WhatsAppBridgeOptions) {}

    private get authPath(): string {
        return path.join(this.opts.dataDir, 'messaging', 'whatsapp', 'native', 'auth');
    }

    /** Refuse redirected native storage before starting or removing credentials. */
    private checkAuthPath(): void {
        let current = this.opts.dataDir;
        for (const segment of ['', 'messaging', 'whatsapp', 'native', 'auth']) {
            current = path.join(current, segment);
            try {
                const stat = fs.lstatSync(current);
                if (stat.isSymbolicLink() || !stat.isDirectory()) {
                    throw new Error('WhatsApp native auth path is not a directory');
                }
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            }
        }
    }

    /** Missing identity, persistence failure or a different account cannot activate saved routes. */
    private acceptsAccount(): boolean {
        if (!this.bot || !this.store || this.bot.getStatus() !== 'connected') return false;
        try {
            const key = this.bot.getMirrorAccountKey();
            if (!key?.trim()) {
                this.accountError = 'WhatsApp account identity is unavailable. Routing is paused.';
                return false;
            }
            if (!this.store.acceptsWhatsAppAccount(key)) {
                this.accountError = 'WhatsApp account differs from saved routing. Re-pair the original account to resume.';
                return false;
            }
            this.accountError = null;
            return true;
        } catch {
            this.accountError = 'WhatsApp account verification failed. Routing is paused.';
            return false;
        }
    }

    async start(): Promise<void> {
        if (this.bot) return;
        const version = ++this.lifecycleVersion;
        if (this.nativeCleanup) await this.nativeCleanup;
        if (version !== this.lifecycleVersion) return;
        this.outboundLifetime = new AbortController();
        this.accountError = null;
        const signal = this.outboundLifetime.signal;
        this.checkAuthPath();
        this.store ??= new MessagingStore(this.opts.dataDir, 'whatsapp');
        const bot = new WhatsAppBot({
            sessionDir: this.authPath,
            deviceName: this.opts.config.userName,
            printQR: false,
            onMessage: async (msg) => {
                if (!signal.aborted && this.bot === bot) return this.onInboundMessage(msg);
            },
            onStatusChange: (status) => {
                if (status === 'connected' && !signal.aborted && this.bot === bot && this.acceptsAccount()) {
                    void this.ensureGroup();
                }
            },
        });
        this.bot = bot;
        try {
            await bot.start();
        } catch (err) {
            if (this.bot === bot) await this.stop();
            throw err;
        }
        if (signal.aborted || this.bot !== bot) return;

        if (bot.getStatus() === 'connected') this.acceptsAccount();
        this.wsHandler = (msg) => this.onWsMessage(msg);
        this.opts.wsRelay.on('message', this.wsHandler);
    }

    async stop(): Promise<void> {
        ++this.lifecycleVersion;
        this.outboundLifetime.abort();
        this.groupCreation?.abort();
        this.groupCreation = null;
        if (this.wsHandler) {
            this.opts.wsRelay.off('message', this.wsHandler);
            this.wsHandler = null;
        }
        const bot = this.bot;
        const store = this.store;
        this.bot = null;
        this.store = null;
        await this.closeNativeBot(bot, store);
    }

    /** Keep the auth database closed to replacements until every prior owner retires. */
    private closeNativeBot(bot: WhatsAppBot | null, store?: MessagingStore | null): Promise<void> {
        const closing = (async () => {
            try {
                await bot?.stop();
            } finally {
                store?.close();
            }
        })();
        const cleanup = Promise.all([this.nativeCleanup, closing]).then(() => {});
        this.nativeCleanup = cleanup;
        // A failed shutdown remains a barrier: reopening may race a live native owner.
        void cleanup.then(() => {
            if (this.nativeCleanup === cleanup) this.nativeCleanup = null;
        }, () => {});
        return cleanup;
    }

    /** Get current WhatsApp bridge status for REST API. */
    getWhatsAppStatus(): WhatsAppStatus {
        return {
            enabled: true,
            status: this.bot?.getNativeStatus() ?? 'disconnected',
            qr: this.bot?.getLastQR() ?? null,
            error: this.accountError ?? this.bot?.getLastError() ?? (!this.opts.config.groupJid && !this.groupCreation
                && this.store?.hasGroupCreation()
                ? 'Group creation outcome needs review. Select an existing WhatsApp group.' : null),
            groupJid: this.opts.config.groupJid,
            userName: this.opts.config.userName,
        };
    }

    /** List WhatsApp groups (for group picker UI). */
    async listGroups(): Promise<Array<{ jid: string; name: string }>> {
        if (!this.bot) return [];
        return this.bot.listGroups();
    }

    /** Persist native settings without activating or changing archived Baileys settings. */
    async updateConfig(patch: { userName?: string; groupJid?: string }): Promise<void> {
        await this.persistWhatsAppConfig(Object.fromEntries(
            Object.entries(patch).filter(([, value]) => value !== undefined),
        ));
        if (patch.userName !== undefined) this.opts.config.userName = patch.userName;
        if (patch.groupJid !== undefined) this.opts.config.groupJid = patch.groupJid;
    }

    /** Stop the current bot, clear session, and reconnect (for re-pairing). */
    async reconnect(): Promise<void> {
        const version = ++this.lifecycleVersion;
        this.outboundLifetime.abort();
        this.groupCreation?.abort();
        this.groupCreation = null;
        if (this.wsHandler) {
            this.opts.wsRelay.off('message', this.wsHandler);
            this.wsHandler = null;
        }
        const previousBot = this.bot;
        this.bot = null;
        await this.closeNativeBot(previousBot);
        if (version !== this.lifecycleVersion) return;
        this.checkAuthPath();
        // Persist the reset before reconnecting so a restart cannot restore the old group.
        await this.persistWhatsAppConfig({ groupJid: undefined });
        if (version !== this.lifecycleVersion) return;
        this.opts.config.groupJid = undefined;
        fs.rmSync(this.authPath, { recursive: true, force: true });
        await this.start();
    }

    /** Create only with durable admission; uncertain outcomes require group selection. */
    private async ensureGroup(): Promise<void> {
        const bot = this.bot;
        const store = this.store;
        if (this.groupCreation || !bot || !store || this.opts.config.groupJid || !this.acceptsAccount()) return;
        const request = new AbortController();
        this.groupCreation = request;
        const active = () => !request.signal.aborted && this.bot === bot && this.store === store
            && !this.opts.config.groupJid && this.acceptsAccount();
        const groupName = `${this.opts.config.userName || 'CoC'} CoC Chat Group`;
        try {
            for (let attempt = 0; attempt < 3; attempt++) {
                if (!active() || bot.getStatus() !== 'connected') return;
                // Leave admission durable across crashes, shutdown and unknown outcomes.
                if (!store.claimGroupCreation()) return;
                try {
                    const jid = await bot.createGroup(groupName, { signal: request.signal });
                    if (!active()) return;
                    this.opts.config.groupJid = jid;
                    try {
                        await this.persistWhatsAppConfig({ groupJid: jid });
                        store.clearGroupCreation();
                    } catch (err) {
                        console.error('[whatsapp-bridge] Failed to persist created group:', err);
                    }
                    return;
                } catch (err) {
                    if (!active()) return;
                    const retry = err instanceof MessagingError && err.retryable
                        && (err.delivery === 'NotAttempted' || err.delivery === 'Rejected');
                    if (!retry) return;
                    store.clearGroupCreation();
                    if (attempt < 2) {
                        await new Promise<void>(resolve => {
                            const finish = () => {
                                clearTimeout(timer);
                                request.signal.removeEventListener('abort', finish);
                                resolve();
                            };
                            const timer = setTimeout(finish,
                                Math.max([10_000, 15_000][attempt], err.retryAfterMs ?? 0));
                            request.signal.addEventListener('abort', finish, { once: true });
                        });
                    }
                }
            }
        } catch {
            // Failed durable admission must prevent dispatch.
            console.error('[whatsapp-bridge] Could not persist group creation admission.');
        } finally {
            if (this.groupCreation === request) this.groupCreation = null;
        }
    }

    /** Save WhatsApp config fields to the config file so they persist across restarts. */
    private async persistWhatsAppConfig(fields: Record<string, string | undefined>): Promise<void> {
        const configPath = path.join(this.opts.dataDir, 'config.yaml');
        let doc: Record<string, any> = {};
        try {
            doc = (jsYaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, any>) ?? {};
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        if (!doc.messaging) doc.messaging = {};
        if (!doc.messaging.whatsapp) doc.messaging.whatsapp = {};
        const native = {
            ...doc.messaging.whatsapp.native,
            enabled: this.opts.config.enabled,
            userName: this.opts.config.userName,
            defaultAgentId: this.opts.config.defaultAgentId,
        };
        for (const [key, value] of Object.entries(fields)) {
            if (value === undefined) delete native[key];
            else native[key] = value;
        }
        doc.messaging.whatsapp.native = native;
        fs.writeFileSync(configPath, jsYaml.dump(doc), { encoding: 'utf8', mode: 0o600 });
    }

    // ── Outbound: CoC process update → WhatsApp ────────────
    private async onWsMessage(msg: WSRelayMessage): Promise<void> {
        if (!this.bot) { console.log('[whatsapp-bridge] WS event ignored: bot not started'); return; }
        if (!this.store) { console.log('[whatsapp-bridge] WS event ignored: store not ready'); return; }

        const bot = this.bot;
        const store = this.store;
        const signal = this.outboundLifetime.signal;
        const active = () => !signal.aborted && this.bot === bot && this.store === store && this.acceptsAccount();
        if (!active()) return;

        let parsed: Record<string, unknown>;
        try {
            parsed = JSON.parse(msg.data);
        } catch {
            return;
        }

        if (parsed.type !== 'process-updated') return;
        const proc = parsed.process as Record<string, unknown> | undefined;
        if (!proc) return;

        const status = proc.status as string;
        const processId = proc.id as string;
        if (!processId) return;

        if (status !== 'completed' && status !== 'running') return;

        const workspaceId = (proc.workspaceId ?? proc.workspace) as string || '';
        const owner = JSON.stringify([msg.agentId, workspaceId, processId]);
        const lock = this._processingLocks;
        // Per-owner concurrency guard to prevent duplicate sends
        if (lock.has(owner)) {
            return;
        }
        lock.add(owner);

        const target = this.opts.config.groupJid;
        if (!target) { lock.delete(owner); return; }

        // Skip if WhatsApp is not connected (e.g. qr-pending, disconnected)
        if (!this.bot || this.bot.getStatus() !== 'connected') {
            console.log(`[whatsapp-bridge] Not connected (status=${this.bot?.getStatus() ?? 'no-bot'}) — skipping outbound for ${processId}`);
            lock.delete(owner);
            return;
        }

        const agentId = msg.agentId;
        const agentAddr = this.getAgentAddress(agentId);
        if (!agentAddr) { console.log(`[whatsapp-bridge] No address for agent ${agentId}`); lock.delete(owner); return; }

        try {
            console.log(`[whatsapp-bridge] Fetching turns of ${processId} from ${agentAddr}`);
            let processData: Record<string, unknown>;
            try {
                ({ process: processData } = await agentChatReadsAt(agentAddr).get(processId, { workspace: workspaceId || undefined }, { signal }));
            } catch (err) {
                if (signal.aborted) throw err;
                console.log(`[whatsapp-bridge] Fetch failed: ${(err as Error).message}`);
                return;
            }
            const turns = (processData.conversationTurns ?? processData.conversation ?? processData.turns) as Array<{ role: string; content?: string; text?: string; streaming?: boolean }> | undefined;
            console.log(`[whatsapp-bridge] Got ${turns?.length ?? 0} turns`);
            if (!turns || turns.length === 0) return;

            if (!active()) return;
            const lastSeen = store.getWatermark(owner);

            // Skip streaming turns to avoid advancing watermark past incomplete content
            let sendableEnd = turns.length;
            for (let i = turns.length - 1; i >= lastSeen; i--) {
                if (turns[i].streaming) { sendableEnd = i; continue; }
                break;
            }

            const newTurns = turns.slice(lastSeen, sendableEnd);
            console.log(`[whatsapp-bridge] lastSeen=${lastSeen} sendableEnd=${sendableEnd} newTurns=${newTurns.length}`);

            if (newTurns.length === 0) return;

            const repoName = await this.resolveWorkspaceName(
                proc.workspaceName as string | undefined,
                (processData.metadata as Record<string, unknown> | undefined)?.workspaceName as string | undefined,
                workspaceId,
                agentAddr,
                signal,
            );
            if (!active()) return;
            const title = (processData.title ?? proc.title ?? '') as string;

            for (const [offset, turn] of newTurns.entries()) {
                const content = (turn.content ?? turn.text ?? '') as string;
                if (!content.trim()) continue;

                const waText = this.formatOutboundMessage({
                    role: turn.role,
                    agent: msg.agentName,
                    repo: repoName,
                    title,
                    content,
                    userName: this.opts.config.userName,
                });

                try {
                    console.log(`[whatsapp-bridge] Sending to WA group ${target}, bot status=${bot.getStatus()}`);
                    if (!active()) return;
                    const destination = store.getWhatsAppDeliveryTarget(owner, lastSeen + offset, target);
                    for (const [chunk, part] of chunkWhatsAppText(waText).entries()) {
                        if (!active()) return;
                        // Persist before dispatch: crashes and unknown results must never replay.
                        if (!store.claimWhatsAppDelivery(owner, lastSeen + offset, chunk)) continue;
                        const waMessageId = await bot.send(destination, part, undefined, { signal });
                        if (!active()) return;
                        store.bindMessage(waMessageId, processId, agentId, `${msg.agentName}:${repoName}`, workspaceId);
                        console.log(`[whatsapp-bridge] Sent to WA: ${waMessageId}`);
                    }
                } catch (err) {
                    console.error('[whatsapp-bridge] Failed to send outbound message:', err);
                }
            }

            // Persist watermark after all sends so restarts don't re-push
            if (active() && sendableEnd > lastSeen) {
                store.setWatermark(owner, sendableEnd);
            }
        } catch (err) {
            console.error('[whatsapp-bridge] Failed to fetch process turns:', err);
        } finally {
            lock.delete(owner);
        }
    }

    /** Format a structured WhatsApp message with two sections. */
    formatOutboundMessage(opts: { role: string; agent: string; repo: string; title: string; content: string; userName?: string }): string {
        return formatWhatsAppOutbound(opts);
    }

    /** Resolve a workspace ID to a human-readable name, using cache and agent API. */
    private async resolveWorkspaceName(
        wsEventName: string | undefined,
        metadataName: string | undefined,
        workspaceId: string,
        agentAddr: string,
        signal?: AbortSignal,
    ): Promise<string> {
        // Prefer names already available
        if (wsEventName) return wsEventName;
        if (metadataName) return metadataName;
        if (!workspaceId) return 'unknown';

        const cacheKey = JSON.stringify([agentAddr, workspaceId]);
        const cached = this._workspaceNameCache.get(cacheKey);
        if (cached) return cached;

        try {
            const workspaces = await listAgentWorkspaces(async (method, path, body) => {
                const res = await fetch(`${agentAddr}${path}`, { method, signal, ...(body ? { body, headers: { 'Content-Type': 'application/json' } } : {}) });
                return { status: res.status, body: await res.text() };
            });
            if (workspaces) {
                for (const ws of workspaces) {
                    if (ws.name) this._workspaceNameCache.set(JSON.stringify([agentAddr, ws.id]), ws.name);
                }
                const name = this._workspaceNameCache.get(cacheKey);
                if (name) return name;
            }
        } catch { /* ignore — fall through to workspaceId */ }

        return workspaceId;
    }

    // ── Inbound: WhatsApp message → CoC session ──────────
    private async onInboundMessage(msg: InboundWAMessage): Promise<void> {
        const store = this.store;
        const bot = this.bot;
        const signal = this.outboundLifetime.signal;
        const active = () => !signal.aborted && this.store === store && this.bot === bot && this.acceptsAccount();
        if (!store || !bot || !active()) return;

        try {
            // Only process messages from our configured group
            const groupJid = this.opts.config.groupJid;
            if (!groupJid || msg.senderJid !== groupJid) return;

            let processId: string | undefined;
            let agentId: string | undefined;
            let workspaceId: string | undefined;
            let isFollowUp = false;
            const text = msg.text.trim();

            // Check if replying to a specific bot message → continue that session
            if (msg.quotedMessageId) {
                const entry = store.lookupMessage(msg.quotedMessageId);
                if (entry) {
                    processId = entry.processId;
                    agentId = entry.agentId;
                    workspaceId = entry.workspaceId;
                    isFollowUp = true;
                }
            }

            // [global] prefix → switch to global session
            const globalMessage = stripWhatsAppGlobalPrefix(text);
            if (!isFollowUp && globalMessage !== null) {
                const stripped = globalMessage;
                const existing = store.getGlobalSession(msg.senderJid);
                if (existing) {
                    processId = existing.processId;
                    agentId = existing.agentId;
                    isFollowUp = true;
                    msg = { ...msg, text: stripped };
                } else {
                    msg = { ...msg, text: stripped };
                    ({ processId, agentId } = await this.resolveGlobalSession(msg.senderJid, stripped, store, signal, active));
                    isFollowUp = false;
                }
            }

            // No reply, no [global] → continue the last active session
            if (!isFollowUp && !processId) {
                const last = store.getLastActiveSession();
                if (last) {
                    processId = last.processId;
                    agentId = last.agentId;
                    workspaceId = last.workspaceId;
                    isFollowUp = true;
                }
            }

            // Still nothing → create a new chat via global session
            if (!isFollowUp || !processId || !agentId) {
                ({ processId, agentId } = await this.resolveGlobalSession(msg.senderJid, msg.text, store, signal, active));
                isFollowUp = false;
            }

            if (!active()) return;
            const agentAddr = this.getAgentAddress(agentId);
            if (!agentAddr) {
                console.error(`[whatsapp-bridge] No address for agent ${agentId}`);
                return;
            }

            if (isFollowUp) {
                const url = `${agentAddr}/rpc/coc.v1.ChatService/SendMessage`;
                console.log(`[whatsapp-bridge] Sending follow-up to ${processId} on ${agentAddr}`);
                const res = await fetch(url, {
                    signal,
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
                    body: JSON.stringify({ chatId: processId, text: msg.text, workspaceId: workspaceId ?? '', deliveryOnly: true }),
                });
                if (!res.ok) {
                    console.error(`[whatsapp-bridge] Follow-up failed: ${res.status}`);
                }
            } else {
                // New chat was already created by resolveGlobalSession
                console.log(`[whatsapp-bridge] New chat created: ${processId}`);
            }
        } catch (err) {
            if (active()) console.error('[whatsapp-bridge] Failed to send inbound message:', err);
        }
    }

    // ── Global session ────────────────────────────────────
    private async resolveGlobalSession(
        senderJid: string, text: string, store: MessagingStore, signal: AbortSignal, active: () => boolean,
    ): Promise<{ processId: string; agentId: string }> {
        signal.throwIfAborted();
        const existing = store.getGlobalSession(senderJid);
        if (existing) return existing;

        const agentId = this.opts.config.defaultAgentId
            ?? this.opts.agentStore.list().find(a => a.status === 'online')?.id;
        if (!agentId) throw new Error('No online agent available for global session');

        const agentAddr = this.getAgentAddress(agentId);
        if (!agentAddr) throw new Error(`No address for agent ${agentId}`);

        // ChatService.CreateChat `task` (POST /api/queue is gone since #1537).
        const res = await fetch(`${agentAddr}/rpc/coc.v1.ChatService/CreateChat`, {
            signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
            body: JSON.stringify({
                task: { type: 'chat', payload: { workspaceId: 'ws-global', prompt: text, mode: 'ask' } },
            }),
        });
        if (!res.ok) throw new Error(`Global session creation failed: ${res.status}`);
        const processId = ((await res.json()) as { chat?: { id?: string } }).chat?.id;
        if (!active()) throw new Error('WhatsApp request cancelled');
        if (typeof processId !== 'string' || !processId.trim()) throw new Error('Missing global session ID');
        store.setGlobalSession(senderJid, processId, agentId);
        return { processId, agentId };
    }

    private getAgentAddress(agentId: string): string | undefined {
        const localUrl = this.opts.tunnelBridge.getLocalUrl(agentId);
        if (localUrl) return localUrl;
        return this.opts.agentStore.get(agentId)?.address;
    }
}
