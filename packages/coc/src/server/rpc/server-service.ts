import * as fs from 'fs';
import * as path from 'path';
import { create, fromJson, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate, ValueSchema } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import {
    API_VERSION, GetServerResponseSchema, ServerSchema, ServerService, servedMethods, VoiceSchema, type Voice,
    type DistributionSchema, type GetTokenUsageResponseSchema, type GetTurnPerformanceResponseSchema, type TokenUsageSchema,
} from '@plusplusoneplusplus/coc-api';
import type { TokenUsageStatsResponse, TurnPerformanceStatsResponse } from '@plusplusoneplusplus/forge';
import { InvalidGroupByError, type StatsOps } from '../admin/stats-ops';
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
    /** Token usage and turn performance aggregates. */
    stats?: StatsOps;
    /** Voice dictation (voice/voice-ops.ts); the voice RPCs are Unimplemented without it. */
    voice?: VoiceOps;
}

/** The commit this build was made from ("dev" when build-info.ts was not generated). */
export function readBuildCommit(): string {
    try {
        const info = require('../core/build-info');
        return typeof info.BUILD_COMMIT === 'string' ? info.BUILD_COMMIT : 'dev';
    } catch {
        return 'dev';
    }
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

export function toTokenUsageResponse(r: TokenUsageStatsResponse): MessageInitShape<typeof GetTokenUsageResponseSchema> {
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

export function toTurnPerformanceResponse(r: TurnPerformanceStatsResponse): MessageInitShape<typeof GetTurnPerformanceResponseSchema> {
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

/**
 * Registers ServerService. `Server.methods` is read from the router when a
 * client asks, so it includes services registered after this one.
 */

export function registerServerService(router: ConnectRouter, deps: ServerServiceDeps): void {
    router.service(ServerService, {
        async getServer() {
            const chatCount = await deps.chatCount?.() ?? 0;
            return create(GetServerResponseSchema, {
                server: create(ServerSchema, {
                    name: deps.getName(),
                    version: deps.version,
                    identity: deps.identity,
                    startedAt: timestampFromDate(deps.startedAt),
                    apiVersion: API_VERSION,
                    usageLimitAutoRetry: deps.usageLimitAutoRetry?.() ?? true,
                    dataDir: deps.dataDir ?? '',
                    configFilePath: deps.configFilePath?.() ?? '',
                    methods: servedMethods(router),
                    dashboardBuild: deps.dashboardBuild?.() ?? '',
                    chatCount: BigInt(chatCount),
                    commit: readBuildCommit(),
                }),
            });
        },
        async getTokenUsage(req) {
            if (!deps.stats) {throw new ConnectError('usage stats are not available on this server', Code.Unimplemented);}
            return toTokenUsageResponse(await deps.stats.tokenUsage({ days: req.days || undefined, timeZone: req.timeZone || undefined }));
        },
        getTurnPerformance(req) {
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

        async getVoice() {
            const ops = voiceOps();
            return { voice: toVoice(await ops.status(), ops.models()) };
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

        async transcribeVoice(req) {
            const ops = voiceOps();
            try {
                return { text: await ops.transcribe(Buffer.from(req.audio)) };
            } catch (error) {
                throw voiceError(error);
            }
        },
    });

    function voiceOps(): VoiceOps {
        if (!deps.voice) {throw new ConnectError('voice dictation is not available on this server', Code.Unimplemented);}
        return deps.voice;
    }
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

/** The CoC package version (src/ and dist/ both sit three levels below package.json). */
export function readCocVersion(): string {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
        return typeof pkg.version === 'string' ? pkg.version : '';
    } catch {
        return '';
    }
}
