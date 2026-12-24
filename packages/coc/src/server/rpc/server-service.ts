import { backgroundCommandsTracker } from '../streaming/background-tasks-registry';
import { readBuildCommit } from '../core/build-metadata';
import { create, fromJson, type JsonObject, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate, ValueSchema } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import type { AdminDataOps } from '../admin/admin-data-ops';
import { readDataStats } from './admin-service';
import {
    API_VERSION, GetServerResponseSchema, runBatchReads, type Server, ServerSchema, ServerService, servedMethods, TerminalSchema, type Terminal,
    type DistributionSchema, type ListTokenUsageResponseSchema, type ListTurnPerformanceResponseSchema, type TokenUsageSchema,
} from '@plusplusoneplusplus/coc-api';
import type { TokenUsageStatsResponse, TurnPerformanceStatsResponse } from '@plusplusoneplusplus/coc-native';
import { InvalidGroupByError, type StatsOps } from '../admin/stats-ops';
import { getServerLogger } from '../logging/server-logger';
import { trackWork } from '../logging/event-loop-watchdog';
import { measurePhases, phaseSummary } from '../logging/request-phases';
import { SLOW_RPC_MS } from './rpc-handler';
import { TerminalOpError, type TerminalOps } from '../terminal/terminal-ops';
import type { TerminalSessionInfo } from '../terminal/types';
import { VoiceOpError, type VoiceOps } from '../voice/voice-ops';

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

/** Which costlier parts of `Server` to fill. */
export interface ServerParts { dataStats: boolean; voice: boolean; chatCount: boolean }

/** `Server` without the fields the live config decides. */
export async function serverFacts(deps: ServerServiceDeps, methods: string[], parts: ServerParts): Promise<Server> {
    if (parts.dataStats && !deps.admin) {throw new ConnectError('data stats are not available on this server', Code.Unimplemented);}
    if (parts.voice && !deps.voice) {throw new ConnectError('voice dictation is not available on this server', Code.Unimplemented);}
    const dataStats = parts.dataStats && deps.admin ? await readDataStats(deps.admin) : undefined;
    const voice = parts.voice ? await deps.voice?.status() : undefined;
    const chatCount = parts.chatCount ? await deps.chatCount?.() ?? 0 : 0;
    return create(ServerSchema, {
        version: deps.version,
        identity: deps.identity,
        startedAt: timestampFromDate(deps.startedAt),
        apiVersion: API_VERSION,
        dataDir: deps.dataDir ?? '',
        methods,
        dashboardBuild: deps.dashboardBuild?.() ?? '',
        chatCount: BigInt(chatCount),
        commit: readBuildCommit(),
        bindAddress: deps.bindAddress ?? '',
        dataStats,
        voice,
        timeZone: serverTimeZone(),
        runningBackgroundCommands: deps.runningBackgroundCommands?.() ?? backgroundCommandsTracker.total(),
    });
}

export function registerServerService(router: ConnectRouter, deps: ServerServiceDeps, more: Partial<ServiceImpl<typeof ServerService>> = {}): void {
    router.service(ServerService, {
        ...more,
        async *batchReads(req, ctx) {
            yield* runBatchReads(router, req.reads, { signal: ctx.signal, header: ctx.requestHeader, around: timeBatchRead });
        },
        async getServer(req, ctx) {
            ctx.responseHeader.set('Cache-Control', 'no-store');
            const wants = (path: string) => req.readMask?.paths.includes(path) ?? false;
            const facts = await serverFacts(deps, servedMethods(router), { dataStats: wants('data_stats'), voice: wants('voice'), chatCount: true });
            const runtime = deps.runtime?.();
            // Another CoC server asking over the event channel (peers/peer-rpc.ts) never learns this
            // server's paths; coc-server leaves them out the same way (rust/server/src/peer_rpc.rs).
            if (ctx.requestHeader.get('x-coc-peer')) {
                Object.assign(facts, { dataDir: '', voice: undefined });
                if (facts.dataStats) {facts.dataStats.dbPath = '';}
            }
            return create(GetServerResponseSchema, {
                server: Object.assign(facts, {
                    name: deps.getName(),
                    usageLimitAutoRetry: deps.usageLimitAutoRetry?.() ?? true,
                    configFilePath: ctx.requestHeader.get('x-coc-peer') ? '' : deps.configFilePath?.() ?? '',
                    // batchReadsGzip: CORS allows Connect-Accept-Encoding (rpc-handler), so a page on
                    // another origin may ask this server's batches for gzip.
                    features: { ...(runtime ? JSON.parse(JSON.stringify(runtime.features)) as JsonObject : {}), batchReadsGzip: true },
                    configRevision: BigInt(runtime?.revision ?? 0),
                }),
            });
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
            return { voice: await voiceCall(() => voiceOps().install(req.model)) };
        },

        async deleteVoiceModel(req) {
            return { voice: await voiceCall(() => voiceOps().deleteModel(req.model)) };
        },

        async fixDictation(req) {
            return voiceCall(() => voiceOps().fix(req.text, req.context || undefined));
        },

        async recordDictationFix(req) {
            return { recorded: await voiceCall(() => voiceOps().recordFix(req.dictated, req.sent)) };
        },

        async transcribeVoice(req) {
            return { text: await voiceCall(() => voiceOps().transcribe(Buffer.from(req.audio), req.prompt || undefined, req.context || undefined)) };
        },
    });

    function terminalOps(): TerminalOps {
        if (!deps.terminals) {throw new ConnectError('terminals are not available on this server', Code.Unimplemented);}
        return deps.terminals;
    }

    function voiceOps(): VoiceOps {
        if (!deps.voice) {throw new ConnectError('voice dictation is not available on this server', Code.Unimplemented);}
        return deps.voice;
    }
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

async function voiceCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        throw error instanceof VoiceOpError ? new ConnectError(error.message, VOICE_CODES[error.kind]) : error;
    }
}
