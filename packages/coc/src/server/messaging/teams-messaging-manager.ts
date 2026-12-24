/**
 * Manages the MS Teams bot lifecycle (connect, disconnect, poll).
 * Persists Teams configuration (team name, channel name, resolved IDs, botName).
 * Uses messaging-owned native Graph OAuth for discovery, provisioning and channel reads/writes.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TeamsBotStatus as BotStatus } from '@plusplusoneplusplus/coc-native';
import type { TrouterStatus } from '@plusplusoneplusplus/coc-native';
import type { InboundTeamsMessage, Ic3DirectMessageRegion, TeamsDestination, TeamsMessageBody, OperationContext, SendReceipt } from '@plusplusoneplusplus/coc-native';
import { TeamsBot } from '@plusplusoneplusplus/coc-native';
import { TeamsOperationError, isIc3DirectMessageRegion, validateAction } from '@plusplusoneplusplus/coc-native';
import { disposeTeamsOAuthCredentials, disposeTeamsMessagingCredentials, getTeamsMessagingCredential, TEAMS_MESSAGING_AUTH } from './teams-native-auth';
import type { SignInCredential, TeamsOAuthFlow } from './teams-oauth-flow';
import { GraphClient } from '@plusplusoneplusplus/coc-native';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { TeamsAttemptStore, type TeamsAttempt, type TeamsFailureCategory, type TeamsAttemptResult, type TeamsEventType, type TeamsSkipReason } from '@plusplusoneplusplus/coc-native';
import { TeamsBindingReleaseError, type TeamsAnswerRelay } from './teams-answer-relay';
import { escapeTeamsHtml, formatTeamsOutbound, type TeamsOutboundSource } from '@plusplusoneplusplus/coc-native';
import { DEFAULT_CONFIG } from '../../config';

// ── Persisted Config ─────────────────────────────────────────

export interface TeamsMessagingConfig {
    tenantId?: string;
    clientId?: string;
    outboundBackend?: 'graph';
    enableTrouter?: boolean;
    ic3Region?: Ic3DirectMessageRegion | null;
    enabled: boolean;
    botName: string;
    teamName: string;
    channelName: string;
    teamId?: string;
    channelId?: string;
}

const PERSISTED_CONFIG_DEFAULTS: TeamsMessagingConfig = {
    outboundBackend: 'graph',
    enableTrouter: false,
    enabled: false,
    botName: 'CoC',
    teamName: 'Coc',
    channelName: 'Coc-General',
};

export function defaultTeamsChannelName(hostname: string): string {
    const machine = hostname.trim().replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '')
        .slice(0, 46).replace(/-+$/g, '');
    return `CoC-${machine || 'Machine'}`;
}

export class TeamsMessageNotSentError extends Error {
    constructor() {
        super('Teams channel is unavailable');
        this.name = 'TeamsMessageNotSentError';
    }
}

// ── Manager ──────────────────────────────────────────────────

export interface TeamsMessagingStatus {
    connectionId: string | null;
    channelReadBackend: 'graph';
    outboundBackend: 'graph';
    enableTrouter: boolean;
    notificationStatus: TrouterStatus;
    ic3Region?: Ic3DirectMessageRegion | null;
    enabled: boolean;
    status: BotStatus;
    error: string | null;
    teamName?: string;
    channelName?: string;
    teamId?: string;
    channelId?: string;
    botName: string;
    tenantId: string | null;
    clientId: string | null;
    authStatus: string | null;
}

/** The channel bridge, whichever process has it. */
export type TeamsConnection = Omit<{ [K in keyof TeamsMessagingManager]: TeamsMessagingManager[K] },
    'adoptIc3Region' | 'getAttemptHistory' | 'recordMirrorOutbound' | 'sendDirectMessage'> & {
    adoptIc3Region(region: Ic3DirectMessageRegion): boolean | Promise<boolean>;
    /** `null` without a history. */
    getAttemptHistory(): TeamsAttempt[] | null | Promise<TeamsAttempt[]>;
};

export class TeamsMessagingManager {
    private readonly ic3RegionListeners = new Set<() => void>();

    getIc3Region(): Ic3DirectMessageRegion | null {
        return this.config.ic3Region ?? null;
    }

    /**
     * Saves a region found by probing Teams, only while none is set: a
     * region picked by hand always wins. Leaves the bridge connected.
     */
    adoptIc3Region(region: Ic3DirectMessageRegion): boolean {
        if (this.config.ic3Region != null || !isIc3DirectMessageRegion(region)) {return false;}
        this.config.ic3Region = region;
        this.saveConfig();
        for (const listener of this.ic3RegionListeners) listener();
        return true;
    }

    onIc3RegionChange(listener: () => void): () => void {
        this.ic3RegionListeners.add(listener);
        return () => { this.ic3RegionListeners.delete(listener); };
    }

    private config: TeamsMessagingConfig;
    private bot: TeamsBot | null = null;
    private _status: BotStatus = 'disconnected';
    private _lastError: string | null = null;
    private readonly configPath: string;
    private onInboundMessage: ((msg: InboundTeamsMessage, observe: (type: TeamsEventType) => void) => Promise<void>) | null = null;
    private readonly inboundContext = new AsyncLocalStorage<{ generation: number; attemptId: string | null }>();
    private generation = 0;
    private authLifetime = new AbortController();
    private invalidOutboundBackend = false;
    private oauthFlow: TeamsOAuthFlow | null = null;
    private history: TeamsAttemptStore | null = null;
    private attemptId: string | null = null;
    private readonly getObservabilityEnabled: () => boolean;
    private readonly getDatabase?: () => NativeDatabase;
    private answerRelay: TeamsAnswerRelay | null = null;
    private answerRelayUnsubscribe: (() => void) | null = null;
    private getAnswerRelayEnabled: () => boolean = () => false;
    private imageLifecycle?: { start: () => void; stop: () => void };

    setImageLifecycle(lifecycle: { start: () => void; stop: () => void }): void {
        this.imageLifecycle?.stop();
        this.imageLifecycle = lifecycle;
    }

    setAnswerRelay(
        relay: TeamsAnswerRelay, unsubscribe?: () => void, isEnabled?: () => boolean,
    ): void {
        this.answerRelay = relay;
        this.answerRelayUnsubscribe = unsubscribe ?? null;
        this.getAnswerRelayEnabled = isEnabled ?? (() => DEFAULT_CONFIG.features.teamsAiAnswerRelay);
    }

    getMirrorAccountKey(): string | undefined { return this.bot?.getMirrorAccountKey(); }

    isMirrorSender(message: InboundTeamsMessage): boolean | undefined {
        return message.botAuthored ? false : this.bot?.isMirrorSender?.(message);
    }

    recordMirrorOutbound(chatKey: string, rootId: string, messageId: string): void {
        const [teamId, channelId] = chatKey.split('\0');
        if (!teamId || !channelId || !this.answerRelay) throw new TeamsMessageNotSentError();
        this.answerRelay.recordOutbound(teamId, channelId, rootId, messageId);
    }

    dispose(): void {
        void this.disconnectForShutdown().catch(() => console.error('[teams-messaging] Disconnect failed during disposal'));
        disposeTeamsMessagingCredentials(this.dataDir);
        disposeTeamsOAuthCredentials(this.dataDir);
        this.answerRelayUnsubscribe?.();
        this.answerRelay?.dispose();
    }

    setOAuthFlow(flow: TeamsOAuthFlow): void {
        this.oauthFlow = flow;
    }

    startOAuth(serverUrl: string, context?: { workspaceId?: string; processId?: string }) {
        if (!this.oauthFlow) throw new Error('Teams authentication is unavailable');
        return this.oauthFlow.start(serverUrl, context);
    }

    getMessagingCredential() {
        if (!this.config.tenantId) throw new RangeError('Configure the Teams messaging tenant ID and sign in');
        return getTeamsMessagingCredential(this.dataDir, this.config.tenantId, this.config.clientId);
    }

    /** What {@link startMessagingOAuth} signs in with. */
    getMessagingSignIn(): SignInCredential { return this.getMessagingCredential(); }

    startMessagingOAuth() {
        if (!this.oauthFlow) throw new Error('Teams authentication is unavailable');
        this.getMessagingCredential();
        return this.oauthFlow.start(TEAMS_MESSAGING_AUTH, undefined, 'Teams messaging');
    }

    cancelOAuth(requestId: string): void { this.oauthFlow?.cancel(requestId); }
    isOAuthPending(requestId: string): boolean { return this.oauthFlow?.isPending(requestId) ?? false; }

    constructor(private readonly dataDir: string, opts?: {
        homeDir?: string;
        getObservabilityEnabled?: () => boolean;
        /** Database for attempt history; without it, attempt history is unavailable. */
        getDatabase?: () => NativeDatabase;
    }) {
        this.configPath = path.join(dataDir, 'teams-messaging.json');
        this.getObservabilityEnabled = opts?.getObservabilityEnabled ?? (() => false);
        this.getDatabase = opts?.getDatabase;
        this.config = this.loadConfig();
    }

    getAttemptHistory(): TeamsAttempt[] | null {
        return this.getAttemptStore()?.list() ?? null;
    }

    private getAttemptStore(): TeamsAttemptStore | null {
        if (!this.getObservabilityEnabled() || !this.getDatabase) return null;
        return this.history ??= new TeamsAttemptStore(this.getDatabase());
    }

    setMessageHandler(handler: (msg: InboundTeamsMessage, observe: (type: TeamsEventType) => void) => Promise<void>): void {
        this.onInboundMessage = handler;
    }

    /** Record only a fixed safe category for the currently originating attempt. */
    recordEvent(type: TeamsEventType, reason?: TeamsSkipReason): void {
        if (!this.getObservabilityEnabled()) return;
        const context = this.inboundContext.getStore();
        if (context && context.generation !== this.generation) return;
        const id = context ? context.attemptId : this.attemptId;
        if (id) this.history?.event(id, type, reason);
    }

    /** Get the current status for the REST API. */
    getStatus(): TeamsMessagingStatus {
        let authStatus: string | null = null;
        if (this.config.tenantId) {
            try {
                const state = this.getMessagingCredential().getStatus();
                authStatus = state === 'authenticated' ? 'authenticated' : state === 'error' ? 'unknown' : 'required';
            } catch { authStatus = 'unknown'; }
        }
        return {
            connectionId: this._status === 'connected' ? this.bot?.getConnectionId() ?? null : null,
            channelReadBackend: 'graph',
            outboundBackend: this.config.outboundBackend ?? 'graph',
            enableTrouter: this.config.enableTrouter === true,
            notificationStatus: this.bot?.getNotificationStatus?.() ?? {
                state: this.config.enableTrouter === true ? 'stopped' : 'disabled', error: null,
            },
            ic3Region: this.getIc3Region(),
            enabled: this.config.enabled,
            status: this._status,
            error: this._lastError,
            teamName: this.config.teamName,
            channelName: this.config.channelName,
            teamId: this.config.teamId,
            channelId: this.config.channelId,
            botName: this.config.botName,
            tenantId: this.config.tenantId ?? null,
            clientId: this.config.clientId ?? null,
            authStatus,
        };
    }

    async readStatus(): Promise<TeamsMessagingStatus> { return this.getStatus(); }

    /** Connection-scoped target, backend and notification changes require reconnect. */
    async updateConfig(patch: Partial<TeamsMessagingConfig>): Promise<void> {
        for (const key of ['tenantId', 'clientId'] as const) {
            if (patch[key] !== undefined && (typeof patch[key] !== 'string'
                || (patch[key] !== '' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(patch[key]!)))) {
                throw new RangeError(`${key} must be a GUID`);
            }
        }
        const authChanged = (patch.tenantId !== undefined && patch.tenantId !== this.config.tenantId)
            || (patch.clientId !== undefined && patch.clientId !== (this.config.clientId ?? ''));
        const previousRegion = this.config.ic3Region ?? null;
        if (this.invalidOutboundBackend && patch.outboundBackend === undefined) {
            throw new RangeError('Configure a valid outboundBackend before updating Teams settings');
        }
        if (patch.outboundBackend !== undefined && patch.outboundBackend !== 'graph') {
            throw new RangeError('outboundBackend must be graph');
        }
        if (patch.enableTrouter !== undefined && typeof patch.enableTrouter !== 'boolean') {
            throw new RangeError('enableTrouter must be a boolean');
        }
        if (patch.ic3Region !== undefined && patch.ic3Region !== null && !isIc3DirectMessageRegion(patch.ic3Region)) {
            throw new RangeError('IC3 region must be amer, emea, apac, or null (unconfigured)');
        }
        if (authChanged || patch.enabled === false || patch.teamName !== undefined || patch.channelName !== undefined || patch.botName !== undefined
            || (this.invalidOutboundBackend && patch.outboundBackend !== undefined)
            || (patch.ic3Region !== undefined && patch.ic3Region !== (this.config.ic3Region ?? null))
            || (patch.enableTrouter !== undefined && patch.enableTrouter !== (this.config.enableTrouter === true))
            || (patch.outboundBackend !== undefined && patch.outboundBackend !== (this.config.outboundBackend ?? 'graph'))) {
            await this.disconnect();
            this._lastError = null;
        }
        if (authChanged || patch.teamName !== undefined || patch.channelName !== undefined) {
            this.config.teamId = undefined;
            this.config.channelId = undefined;
        }
        Object.assign(this.config, patch);
        if (this.config.clientId === '') this.config.clientId = undefined;
        if (this.config.tenantId === '') this.config.tenantId = undefined;
        if (patch.outboundBackend !== undefined) this.invalidOutboundBackend = false;
        this.saveConfig();
        if ((this.config.ic3Region ?? null) !== previousRegion) {
            for (const listener of this.ic3RegionListeners) listener();
        }
    }

    /** Connect the messaging-owned Graph channel and its routed IC3 operations. */
    async connect(): Promise<void> {
        const history = this.getAttemptStore();
        const attemptId = history?.start();
        if (this.invalidOutboundBackend) {
            this._lastError = 'Invalid saved outbound backend; configure Teams connection settings and reconnect';
            this._status = 'error';
            if (attemptId) history?.finish(attemptId, 'failed', 'configuration');
            throw new Error(this._lastError);
        }
        if (!this.config.enabled) {
            this._lastError = 'Teams integration is disabled';
            this._status = 'disconnected';
            if (attemptId) history?.finish(attemptId, 'failed', 'configuration');
            throw new Error(this._lastError);
        }

        // Stop existing bot if running
        let generation: number;
        try {
            const stopping = this.disconnect('superseded');
            generation = this.generation;
            await stopping;
        } catch (err) {
            if (attemptId) history?.finish(attemptId, 'failed', 'unknown');
            throw err;
        }
        if (generation !== this.generation) {
            throw new Error('Teams connection cancelled');
        }
        this.attemptId = attemptId ?? null;
        this._status = 'connecting';
        this._lastError = null;
        let failureCategory: TeamsFailureCategory = 'configuration';
        let connectedRecorded = false;
        let terminal = false;

        try {
            if (!this.onInboundMessage) throw new Error('Teams command router is unavailable');

            const credential = this.getMessagingCredential();

            // Step 2: Acquire a token from the host's source-pinned native provider.
            this._status = 'authenticating';
            if (attemptId) history?.phase(attemptId, 'authenticating');
            failureCategory = 'authentication';
            const token = await credential.getToken(this.authLifetime.signal);
            if (generation !== this.generation || !this.config.enabled) throw new Error('Teams connection cancelled');

            // Discovery, provisioning and all requests share the same selected Graph account.
            if (attemptId) history?.phase(attemptId, 'resolving');
            failureCategory = 'resolution';
            const graph = new GraphClient({ bearerToken: token,
                signal: AbortSignal.any([this.authLifetime.signal, AbortSignal.timeout(120_000)]),
                acquireToken: (signal, forceRefresh) => credential.getToken(signal, forceRefresh),
            });
            const resolved = await graph.resolveOrCreateTeamAndChannel(this.config.teamName, this.config.channelName, this.config);
            if (generation !== this.generation || !this.config.enabled) throw new Error('Teams connection cancelled');
            this.config.teamId = resolved.teamId;
            this.config.channelId = resolved.channelId;
            this.saveConfig();

            // The channel scanner preserves authoritative roots and durable reply admission.
            if (attemptId) history?.phase(attemptId, 'starting-polling');
            failureCategory = 'polling';
            this.imageLifecycle?.start();
            const bot = new TeamsBot({
                mode: 'channel',
                channelReadBackend: 'graph',
                graphReadOptions: { acquireToken: (signal, forceRefresh) => credential.getToken(signal, forceRefresh) },
                receiveImages: true,
                operationRoutes: {
                    chatSend: 'ic3',
                    channelSend: 'graph', channelReply: 'graph',
                },
                graphOutboundOptions: { acquireToken: (signal, forceRefresh) => credential.getToken(signal, forceRefresh) },
                enableTrouter: this.config.enableTrouter === true,
                teamId: resolved.teamId,
                auth: {
                    acquireToken: (signal, forceRefresh) => credential.getToken(signal, forceRefresh),
                    account: credential.getAccount(),
                },
                botName: this.config.botName,
                ic3DirectMessageOptions: { region: this.config.ic3Region ?? undefined },
                pollChannelReplies: () => this.getAnswerRelayEnabled(),
                onChannelRootDiscovered: async root => {
                    if (generation !== this.generation || !this.getAnswerRelayEnabled()) return;
                    this.answerRelay?.recordDiscoveredRoot(resolved.teamId, root);
                },
                channelThreadRoots: channelId => this.getAnswerRelayEnabled()
                    ? this.answerRelay?.threadRoots(resolved.teamId, channelId) ?? [] : [],
                isOwnChannelReply: msg => this.getAnswerRelayEnabled()
                    && (this.answerRelay?.isOwnReply(resolved.teamId, msg) ?? false),
                isKnownChannelReply: msg => this.getAnswerRelayEnabled()
                    && (this.answerRelay?.hasSeenReply(resolved.teamId, msg) ?? false),
                onMessage: async (msg) => {
                    if (generation !== this.generation || terminal || !this.onInboundMessage) return;
                    await this.inboundContext.run({ generation, attemptId: attemptId ?? null },
                        () => this.onInboundMessage!(msg, (type) => this.recordEvent(type)));
                    if (msg.replyToMessageId && this.getAnswerRelayEnabled()
                        && this.answerRelay?.hasInbound(msg)) {
                        this.answerRelay?.recordSeenReply(resolved.teamId, msg);
                    }
                },
                onPoll: (outcome) => {
                    if (generation === this.generation && attemptId && this.getObservabilityEnabled()) history?.poll(attemptId, outcome);
                },
                onInbound: (outcome, reason) => {
                    if (generation === this.generation && attemptId && this.getObservabilityEnabled() && reason !== 'unchanged') {
                        history?.event(attemptId, outcome === 'observed' ? 'inbound-observed' : 'inbound-skipped', reason);
                    }
                },
                onStatusChange: (s) => {
                    if (generation !== this.generation || terminal) return;
                    this._status = s;
                    if (s === 'connected') {
                        this._lastError = null;
                        if (!connectedRecorded) {
                            connectedRecorded = true;
                            if (attemptId && this.attemptId === attemptId) history?.phase(attemptId, 'connected');
                        }
                    } else if (connectedRecorded && (s === 'disconnected' || s === 'error')) {
                        this.imageLifecycle?.stop();
                        terminal = true;
                        if (attemptId && this.attemptId === attemptId) {
                            history?.finish(attemptId, s === 'error' ? 'failed' : 'disconnected',
                                s === 'error' ? 'polling' : undefined);
                            this.attemptId = null;
                        }
                    }
                },
                onError: (e) => { if (generation === this.generation) this._lastError = e; },
            });
            this.bot = bot;
            bot.setChannelId(resolved.channelId);
            await bot.start();
            if (generation !== this.generation || !this.config.enabled) {
                await bot.stop();
                throw new Error('Teams connection cancelled');
            }
            if (!bot.isConnected()) throw new Error(this._lastError ?? 'Teams bot did not connect');
            try {
                await this.answerRelay?.reconnected();
            } catch (error) {
                if (!(error instanceof TeamsBindingReleaseError)) throw error;
                console.error('[teams-answer-relay] Binding release reconciliation failed');
            }
        } catch (err: any) {
            if (generation === this.generation) {
                this._lastError = err.message ?? 'Failed to connect';
                await this.disconnect('failed', failureCategory);
                this._status = 'error';
            }
            throw err;
        }
    }

    disconnectForShutdown(): Promise<void> { return this.disconnect('disconnected'); }

    async disconnect(result: TeamsAttemptResult = 'disconnected', category?: TeamsFailureCategory): Promise<void> {
        this.imageLifecycle?.stop();
        this.oauthFlow?.cancel();
        this.authLifetime.abort();
        this.authLifetime = new AbortController();
        this.generation++;
        const generation = this.generation;
        const attemptId = this.attemptId;
        this.attemptId = null;
        if (attemptId) this.history?.finish(attemptId, result, category);
        const bot = this.bot;
        this.bot = null;
        try {
            await bot?.stop();
        } finally {
            if (generation === this.generation) this._status = 'disconnected';
        }
    }

    /** Send a message to the configured channel. Optionally reply to a specific message. */
    async sendMessage(text: string, replyToId?: string, source: TeamsOutboundSource = 'markdown'): Promise<string> {
        const context = this.inboundContext.getStore();
        const id = context ? (context.generation === this.generation ? context.attemptId : null) : this.attemptId;
        const generation = this.generation;
        try {
            if (context && context.generation !== generation) throw new TeamsMessageNotSentError();
            if (!this.bot || this._status !== 'connected' || !this.config.channelId) throw new TeamsMessageNotSentError();
            const targetChannelId = this.config.channelId;
            const bot = this.bot;
            const messageId = await bot.send(targetChannelId, formatTeamsOutbound(text, source), replyToId ? { replyToId } : undefined);
            if (replyToId && this.getAnswerRelayEnabled() && this.config.teamId && messageId) {
                this.answerRelay?.recordOutbound(this.config.teamId, targetChannelId, replyToId, messageId);
            }
            if (id && generation === this.generation && this.getObservabilityEnabled()) this.history?.send(id, 'accepted');
            return messageId;
        } catch (err) {
            if (id && generation === this.generation && this.getObservabilityEnabled()) this.history?.send(id, 'rejected');
            throw err;
        }
    }

    async reactToChannelMessage(msg: InboundTeamsMessage): Promise<void> {
        const context = this.inboundContext.getStore();
        if (context && context.generation !== this.generation) throw new TeamsMessageNotSentError();
        if (!this.bot || this._status !== 'connected' || !this.config.teamId
            || !this.config.channelId || msg.channelId !== this.config.channelId) {
            throw new TeamsMessageNotSentError();
        }
        await this.bot.reactToChannelMessage(msg);
    }

    /** Explicit send-only 1:1 entry point; it never uses the channel bridge's send/retry path. */
    async sendDirectMessage(destination: Extract<TeamsDestination, { kind: 'chat' }>,
        body: TeamsMessageBody, context?: OperationContext): Promise<SendReceipt> {
        if (!this.config.enabled || !this.bot || this._status !== 'connected') {
            throw new TeamsOperationError('Teams integration is disabled or disconnected', 'ic3', 'unavailable', 'not-attempted');
        }
        if (!destination.connectionId || destination.connectionId !== this.bot.getConnectionId()) {
            throw new TeamsOperationError('Teams connection changed; read status again before sending',
                'ic3', 'invalid-target', 'not-attempted');
        }
        validateAction({ kind: 'send', destination, body }, 'ic3', this.bot.getConnectionId());
        const html = body.contentType === 'html' ? body.content
            : escapeTeamsHtml(body.content).replace(/\r\n|\r|\n/g, '<br>');
        return this.bot.sendMessage(destination, {
            ...body, content: formatTeamsOutbound(html, 'html'), contentType: 'html',
        }, context);
    }

    // ── Private helpers ──────────────────────────────────────

    private loadConfig(): TeamsMessagingConfig {
        try {
            if (fs.existsSync(this.configPath)) {
                const raw = fs.readFileSync(this.configPath, 'utf-8');
                const config = { ...PERSISTED_CONFIG_DEFAULTS, ...JSON.parse(raw) };
                if (config.outboundBackend !== 'graph') {
                    this.invalidOutboundBackend = true;
                    config.outboundBackend = 'graph';
                    this._lastError = 'Invalid saved outbound backend; configure Teams connection settings and reconnect';
                }
                config.enableTrouter = config.enableTrouter === true;
                if (config.ic3Region != null && !isIc3DirectMessageRegion(config.ic3Region)) {
                    config.ic3Region = null;
                    this._lastError = 'Invalid saved IC3 region; configure Teams connection settings and reconnect';
                }
                return {
                    tenantId: config.tenantId, clientId: config.clientId,
                    enabled: config.enabled, botName: config.botName,
                    teamName: config.teamName, channelName: config.channelName,
                    teamId: config.teamId, channelId: config.channelId,
                    outboundBackend: config.outboundBackend, enableTrouter: config.enableTrouter,
                    ic3Region: config.ic3Region,
                };
            }
        } catch (err) {
            this._status = 'error';
            this._lastError = `Cannot read Teams settings: ${err instanceof Error ? err.message : String(err)}`;
            return { ...PERSISTED_CONFIG_DEFAULTS };
        }
        return { ...PERSISTED_CONFIG_DEFAULTS, channelName: defaultTeamsChannelName(os.hostname()) };
    }

    private saveConfig(): void {
        fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
        fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2));
    }

}
