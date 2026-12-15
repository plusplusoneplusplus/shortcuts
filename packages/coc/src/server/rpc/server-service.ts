import * as fs from 'fs';
import { createContainerMethods } from './container-rpc';
import { createDelegationMethods } from './delegation-rpc';
import type { ContainerLinkOps } from '../container-link/container-link-ops';
import type { ContainerSessionOps } from '../container-sessions/container-session-ops';
import type { RemoteDelegationOps } from '../delegation/remote-delegation-ops';
import * as path from 'path';
import { create, fromJson, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate, ValueSchema } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import {
    API_VERSION, GetServerResponseSchema, ServerSchema, ServerService, servedMethods,
    type DistributionSchema, type GetTokenUsageResponseSchema, type GetTurnPerformanceResponseSchema, type TokenUsageSchema,
} from '@plusplusoneplusplus/coc-api';
import type { TokenUsageStatsResponse, TurnPerformanceStatsResponse } from '@plusplusoneplusplus/forge';
import { InvalidGroupByError, type StatsOps } from '../admin/stats-ops';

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
    /** Remote delegation admission (destination side). */
    delegation?: RemoteDelegationOps;
    /** This server's link to a CoC container. */
    containerLink?: ContainerLinkOps;
    /** Container sessions, while containerDefaultAgent is on. */
    containerSessions?: () => ContainerSessionOps | undefined;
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
        ...createContainerMethods({ link: deps.containerLink, sessions: deps.containerSessions }),
        ...createDelegationMethods(deps.delegation),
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
