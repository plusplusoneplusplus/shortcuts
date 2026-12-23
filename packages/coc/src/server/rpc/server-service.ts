import { createDelegationMethods, delegationCapabilities } from './delegation-rpc';
import { backgroundCommandsTracker } from '../streaming/background-tasks-registry';
import type { RemoteDelegationOps } from '../delegation/remote-delegation-ops';
import { readBuildCommit } from '../core/build-metadata';
import { create, fromJson, toJson, type JsonObject, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate, ValueSchema } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import type { AdminDataOps } from '../admin/admin-data-ops';
import { readDataStats } from './admin-service';
import {
    API_VERSION, GetServerResponseSchema, runBatchReads, ServerSchema, ServerService, servedMethods, TerminalSchema, VoiceSchema, type Server, type Terminal, type Voice,
    type DistributionSchema, type ListTokenUsageResponseSchema, type ListTurnPerformanceResponseSchema, type TokenUsageSchema,
} from '@plusplusoneplusplus/coc-api';
import type { TokenUsageStatsResponse, TurnPerformanceStatsResponse } from '@plusplusoneplusplus/coc-native';
import { InvalidGroupByError, type StatsOps } from '../admin/stats-ops';
import { getServerLogger } from '../logging/server-logger';
import { trackWork } from '../logging/event-loop-watchdog';
import { measurePhases, phaseSummary } from '../logging/request-phases';
import { SLOW_RPC_MS } from './rpc-handler';
import { TerminalOpError, type TerminalOps } from '../terminal/terminal-ops';
import type { TerminalSessionInfo } from '@plusplusoneplusplus/coc-native';
import { VoiceOpError, type VoiceModelsResponse, type VoiceOps, type VoiceStatus } from '../voice/voice-ops';

type ForgeTokenUsage = TokenUsageStatsResponse['entries'][number]['dayTotal'];
type ForgeDistribution = TurnPerformanceStatsResponse['groups'][number]['ttftMs'];

export interface ServerServiceDeps {
    /** Current display name (configured server name or short host name). */
    getName: () => string;
    version: string;
    identity: string;
    startedAt: Date;
    /** Global `chat.usageLimitAutoRetry` (default on). */
    usageLimitAutoRetry?: () => boolean;
    /** The data directory this process uses. */
    dataDir?: string;
    /** The config file SettingService writes at SERVER scope. */
    configFilePath?: () => string;
    /** Content hash of the dashboard bundle served now. */
    dashboardBuild?: () => string;
    /** Number of chats (processes) in the store. */
    chatCount?: () => Promise<number>;
    /** Commands chats left running after their turns; the shared tracker's count when unset. */
    runningBackgroundCommands?: () => number;
    /** Token usage and turn performance aggregates. */
    stats?: StatsOps;
    /** Remote delegation admission (destination side). */
    delegation?: RemoteDelegationOps;
    /** Terminal sessions (terminal/terminal-ops.ts); the terminal RPCs are Unimplemented without it. */
    terminals?: TerminalOps;
    /** Voice dictation (voice/voice-ops.ts); the voice RPCs are Unimplemented without it. */
    voice?: VoiceOps;
    /** The dashboard's feature flags and the config revision (Server.features, config_revision). */
    runtime?: () => { features: Record<string, unknown>; revision: number };
    /** Address the HTTP server is bound to. */
    bindAddress?: string;
    /** Server.data_stats (read_mask "data_stats"). */
    admin?: Pick<AdminDataOps, 'stats'>;
}

const timestampOf = (iso: string) => {
    const date = new Date(iso);
    return timestampFromDate(Number.isFinite(date.getTime()) ? date : new Date());
};

export function toTokenUsageMessage(u: ForgeTokenUsage): MessageInitShape<typeof TokenUsageSchema> {
    return {
        inputTokens: BigInt(Math.round(u.inputTokens)),
        outputTokens: BigInt(Math.round(u.outputTokens)),
        cacheReadTokens: BigInt(Math.round(u.cacheReadTokens)),
        cacheWriteTokens: BigInt(Math.round(u.cacheWriteTokens)),
        totalTokens: BigInt(Math.round(u.totalTokens)),
        turnCount: u.turnCount,
        cost: u.cost,
        actualUsdCost: u.actualUsdCost,
        estimatedUsdCost: u.estimatedUsdCost,
        displayedUsdCost: u.displayedUsdCost,
        displayedUsdCostSource: u.displayedUsdCostSource ?? '',
        costBreakdown: u.costBreakdown,
        pricingSource: u.pricingSource ?? '',
        pricingUnavailable: u.pricingUnavailable === true,
        durationMs: u.duration !== undefined ? BigInt(Math.round(u.duration)) : undefined,
    };
}

export function toTokenUsageResponse(r: TokenUsageStatsResponse): MessageInitShape<typeof ListTokenUsageResponseSchema> {
    return {
        days: r.entries.map(e => ({
            date: e.date,
            byModel: Object.fromEntries(Object.entries(e.byModel).map(([model, usage]) => [model, toTokenUsageMessage(usage)])),
            total: toTokenUsageMessage(e.dayTotal),
        })),
        models: r.models,
        generatedAt: timestampOf(r.generatedAt),
        timeZone: r.timeZone ?? '',
    };
}

const distributionOf = (d: ForgeDistribution): MessageInitShape<typeof DistributionSchema> => ({
    p50: d.p50 ?? undefined, p90: d.p90 ?? undefined, p99: d.p99 ?? undefined,
    mean: d.mean ?? undefined, min: d.min ?? undefined, max: d.max ?? undefined, n: d.n,
});

export function toTurnPerformanceResponse(r: TurnPerformanceStatsResponse): MessageInitShape<typeof ListTurnPerformanceResponseSchema> {
    return {
        groups: r.groups.map(g => ({
            key: Object.fromEntries(Object.entries(g.key).map(([dim, value]) => [dim, fromJson(ValueSchema, value)])),
            turnCount: g.turnCount,
            ttftMs: distributionOf(g.ttftMs),
            tpsGeneration: distributionOf(g.tpsGeneration),
            tpsWall: distributionOf(g.tpsWall),
            outputTokens: BigInt(Math.round(g.outputTokens)),
        })),
        groupBy: r.groupBy,
        days: r.days ?? undefined,
        totalEvents: r.totalEvents,
        excludedNonCompleted: r.excludedEvents.nonCompleted,
        excludedNoFirstToken: r.excludedEvents.noFirstToken,
        excludedNoTokenUsage: r.excludedEvents.noTokenUsage,
        generatedAt: timestampOf(r.generatedAt),
    };
}

/** The zone cron schedules run in: the one `Date` uses in this process. */
export function serverTimeZone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function requireVoice({ voice }: Pick<ServerServiceDeps, 'voice'>): VoiceOps {
    if (!voice) {throw new ConnectError('voice dictation is not available on this server', Code.Unimplemented);}
    return voice;
}

/** What GetServer answers, with the parts a read mask asks for. */
export async function readServer(deps: ServerServiceDeps, methods: () => string[], wants: { dataStats: boolean; voice: boolean }): Promise<Server> {
    if (wants.dataStats && !deps.admin) {throw new ConnectError('data stats are not available on this server', Code.Unimplemented);}
    const dataStats = wants.dataStats && deps.admin ? await readDataStats(deps.admin) : undefined;
    const voice = wants.voice ? await (async () => { const ops = requireVoice(deps); return toVoice(await ops.status(), ops.models()); })() : undefined;
    const chatCount = await deps.chatCount?.() ?? 0;
    const runtime = deps.runtime?.();
    return create(ServerSchema, {
        name: deps.getName(),
        version: deps.version,
        identity: deps.identity,
        startedAt: timestampFromDate(deps.startedAt),
        apiVersion: API_VERSION,
        usageLimitAutoRetry: deps.usageLimitAutoRetry?.() ?? true,
        dataDir: deps.dataDir ?? '',
        configFilePath: deps.configFilePath?.() ?? '',
        methods: methods(),
        dashboardBuild: deps.dashboardBuild?.() ?? '',
        chatCount: BigInt(chatCount),
        commit: readBuildCommit(),
        // batchReadsGzip: CORS allows Connect-Accept-Encoding (rpc-handler), so a page on
        // another origin may ask this server's batches for gzip.
        features: { ...(runtime ? JSON.parse(JSON.stringify(runtime.features)) as JsonObject : {}), batchReadsGzip: true },
        configRevision: BigInt(runtime?.revision ?? 0),
        bindAddress: deps.bindAddress ?? '',
        dataStats,
        delegation: delegationCapabilities(deps.delegation),
        voice,
        timeZone: serverTimeZone(),
        runningBackgroundCommands: deps.runningBackgroundCommands?.() ?? backgroundCommandsTracker.total(),
    });
}

/**
 * The `server-info` query (`front-events.ts`): what coc-server's GetServer
 * needs from this server. `features` goes beside the message as JSON text,
 * which keeps its key order in coc-server.
 */
export function createServerInfoQuery(deps: ServerServiceDeps, methods: () => string[]): (body: Record<string, unknown>) => Promise<object | undefined> {
    return async ({ dataStats = false, voice = false }) => {
        if (typeof dataStats !== 'boolean' || typeof voice !== 'boolean') {return undefined;}
        const { features, ...server } = await readServer(deps, methods, { dataStats, voice });
        return { server: toJson(ServerSchema, server), features: JSON.stringify(features ?? {}) };
    };
}

/**
 * Registers ServerService. `Server.methods` is read from the router when a
 * client asks, so it includes services registered after this one. `more`
 * carries the methods built elsewhere (log and data, remote servers, devices).
 */
/**
 * Runs one batched read with its own phase timings, names it for stall logs,
 * and logs it with that split when it took {@link SLOW_RPC_MS} or more, like a
 * slow /rpc call.
 */
async function timeBatchRead<T>(method: string, read: () => Promise<T>): Promise<T> {
    const startTime = Date.now();
    const endWork = trackWork(`BatchReads POST /rpc/${method}`);
    try {
        const { result, phases } = await measurePhases(read);
        const durationMs = Date.now() - startTime;
        if (durationMs >= SLOW_RPC_MS) {
            getServerLogger().warn({ method: 'POST', path: `/rpc/${method}`, batch: true, durationMs, ...phaseSummary(phases, durationMs) }, 'slow request');
        }
        return result;
    } finally {
        endWork();
    }
}

export function registerServerService(router: ConnectRouter, deps: ServerServiceDeps, more: Partial<ServiceImpl<typeof ServerService>> = {}): void {
    router.service(ServerService, {
        ...more,
        ...createDelegationMethods(deps.delegation),
        async *batchReads(req, ctx) {
            yield* runBatchReads(router, req.reads, { signal: ctx.signal, header: ctx.requestHeader, around: timeBatchRead });
        },
        async getServer(req, ctx) {
            ctx.responseHeader.set('Cache-Control', 'no-store');
            const wants = (path: string) => req.readMask?.paths.includes(path) ?? false;
            const server = await readServer(deps, () => servedMethods(router), { dataStats: wants('data_stats'), voice: wants('voice') });
            return create(GetServerResponseSchema, { server });
        },
        async listTokenUsage(req) {
            if (!deps.stats) {throw new ConnectError('usage stats are not available on this server', Code.Unimplemented);}
            return toTokenUsageResponse(await deps.stats.tokenUsage({ days: req.days || undefined, timeZone: req.timeZone || undefined }));
        },
        listTurnPerformance(req) {
            if (!deps.stats) {throw new ConnectError('usage stats are not available on this server', Code.Unimplemented);}
            try {
                return toTurnPerformanceResponse(deps.stats.turnPerformance({
                    days: req.days || undefined, groupBy: req.groupBy, firstTurnOnly: req.firstTurnOnly, processId: req.chatId || undefined,
                }));
            } catch (error) {
                if (error instanceof InvalidGroupByError) {throw new ConnectError(error.message, Code.InvalidArgument);}
                throw error;
            }
        },

        async listTerminals(req) {
            const sessions = await terminalCall(() => terminalOps().list(req.repoId));
            return { terminals: sessions.map(toTerminal) };
        },

        async deleteTerminal(req) {
            await terminalCall(() => terminalOps().delete(req.repoId, req.id));
            return {};
        },

        async restartTerminal(req) {
            const { session, notice } = await terminalCall(() => terminalOps().restart(req.repoId, req.id));
            return { terminal: toTerminal(session), notice: notice ?? '' };
        },

        async installVoice(req) {
            const ops = voiceOps();
            const models = voiceCall(() => ops.install(req.model));
            return { voice: toVoice(await ops.status(), models) };
        },

        async deleteVoiceModel(req) {
            const ops = voiceOps();
            const models = voiceCall(() => ops.deleteModel(req.model));
            return { voice: toVoice(await ops.status(), models) };
        },

        async fixDictation(req) {
            return voiceOps().fix(req.text, req.context || undefined);
        },

        async recordDictationFix(req) {
            return { recorded: voiceOps().recordFix(req.dictated, req.sent) };
        },

        async transcribeVoice(req) {
            const ops = voiceOps();
            try {
                return { text: await ops.transcribe(Buffer.from(req.audio), req.prompt || undefined, req.context || undefined) };
            } catch (error) {
                throw voiceError(error);
            }
        },
    });

    function terminalOps(): TerminalOps {
        if (!deps.terminals) {throw new ConnectError('terminals are not available on this server', Code.Unimplemented);}
        return deps.terminals;
    }

    const voiceOps = () => requireVoice(deps);
}

async function terminalCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof TerminalOpError) {
            throw new ConnectError(error.message, error.kind === 'running' ? Code.FailedPrecondition : Code.NotFound);
        }
        throw error;
    }
}

/** A terminal session as a Terminal message. */
export function toTerminal(s: TerminalSessionInfo): Terminal {
    const at = (ms: number | undefined) => (ms ? timestampFromDate(new Date(ms)) : undefined);
    return create(TerminalSchema, {
        id: s.id,
        repoId: s.workspaceId,
        status: s.status,
        cols: s.cols,
        rows: s.rows,
        createdAt: at(s.createdAt),
        lastActivityAt: at(s.lastActivity),
        pid: s.pid ?? 0,
        exitedAt: at(s.exitedAt),
        ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
        cwd: s.cwd,
        title: s.title,
    });
}

const VOICE_CODES: Record<VoiceOpError['kind'], Code> = {
    disabled: Code.FailedPrecondition,
    invalid: Code.InvalidArgument,
    busy: Code.AlreadyExists,
    downloading: Code.FailedPrecondition,
    engine: Code.Unavailable,
    failed: Code.Internal,
};

function voiceError(error: unknown): unknown {
    return error instanceof VoiceOpError ? new ConnectError(error.message, VOICE_CODES[error.kind]) : error;
}

function voiceCall<T>(work: () => T): T {
    try {
        return work();
    } catch (error) {
        throw voiceError(error);
    }
}

/** Status and the model catalog as one Voice. */
export function toVoice(status: VoiceStatus, models: VoiceModelsResponse): Voice {
    const bytes = (n: number | undefined) => BigInt(n ?? 0);
    return create(VoiceSchema, {
        enabled: status.enabled,
        engine: status.engine,
        ready: status.ready,
        live: status.live,
        model: status.model ?? '',
        modelDownloaded: status.modelDownloaded ?? false,
        ...(status.download ? { download: { receivedBytes: bytes(status.download.receivedBytes), totalBytes: bytes(status.download.totalBytes) } } : {}),
        problem: status.problem ?? models.problem ?? '',
        binary: models.binary ?? '',
        installer: models.installer,
        homebrewInstallCommand: models.homebrewInstallCommand ?? '',
        ...(models.install ? { install: {
            status: models.install.status, step: models.install.step,
            receivedBytes: bytes(models.install.receivedBytes), totalBytes: bytes(models.install.totalBytes), error: models.install.error ?? '',
        } } : {}),
        models: models.models.map(m => ({
            id: m.id, sizeMb: m.sizeMB, englishOnly: m.englishOnly, note: m.note, recommended: m.recommended, downloaded: m.downloaded,
            sizeBytes: bytes(m.sizeBytes),
            ...(m.download ? { download: { receivedBytes: bytes(m.download.receivedBytes), totalBytes: bytes(m.download.totalBytes) } } : {}),
            error: m.error ?? '',
        })),
    });
}
