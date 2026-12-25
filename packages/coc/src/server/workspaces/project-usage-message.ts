/** What another CoC server answers `GetProjectUsage` with, as this server's own usage. */
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { GetProjectUsageResponse, TokenUsage as TokenUsageMessage } from '@plusplusoneplusplus/coc-api';
import type { TokenUsage } from '../../agents';
import type { ProjectUsage } from './project-usage';

function fromTokenUsageMessage(u: TokenUsageMessage | undefined): TokenUsage {
    const n = (v: bigint | undefined) => Number(v ?? 0n);
    return {
        inputTokens: n(u?.inputTokens), outputTokens: n(u?.outputTokens),
        cacheReadTokens: n(u?.cacheReadTokens), cacheWriteTokens: n(u?.cacheWriteTokens),
        totalTokens: n(u?.totalTokens), turnCount: u?.turnCount ?? 0,
        ...(u?.cost !== undefined ? { cost: u.cost } : {}),
        ...(u?.actualUsdCost !== undefined ? { actualUsdCost: u.actualUsdCost } : {}),
        ...(u?.estimatedUsdCost !== undefined ? { estimatedUsdCost: u.estimatedUsdCost } : {}),
        ...(u?.displayedUsdCost !== undefined ? { displayedUsdCost: u.displayedUsdCost } : {}),
        ...(u?.displayedUsdCostSource ? { displayedUsdCostSource: u.displayedUsdCostSource as TokenUsage['displayedUsdCostSource'] } : {}),
        ...(u?.costBreakdown ? { costBreakdown: { inputUsd: u.costBreakdown.inputUsd, cachedInputUsd: u.costBreakdown.cachedInputUsd, cacheWriteUsd: u.costBreakdown.cacheWriteUsd, outputUsd: u.costBreakdown.outputUsd } } : {}),
        ...(u?.pricingSource ? { pricingSource: u.pricingSource } : {}),
        ...(u?.pricingUnavailable ? { pricingUnavailable: true } : {}),
    };
}

/** A remote server's GetProjectUsageResponse, back as ProjectUsage. */
export function fromProjectUsageResponse(r: GetProjectUsageResponse): ProjectUsage {
    return {
        total: fromTokenUsageMessage(r.total),
        models: r.models.map(m => ({ model: m.model, usage: fromTokenUsageMessage(m.usage) })),
        threads: r.threads.map(t => ({
            chatId: t.chatId, title: t.title, workspaceId: t.workspaceId, serverId: t.serverId, serverLabel: t.serverLabel,
            projectChat: t.projectChat, model: t.model, usage: fromTokenUsageMessage(t.usage), pullRequests: t.pullRequests,
            mergedPullRequests: t.mergedPullRequests, linesAdded: t.linesAdded, linesRemoved: t.linesRemoved, artifacts: t.artifacts,
            ...(t.startedAt ? { startedAt: timestampDate(t.startedAt) } : {}),
            ...(t.linkId ? { linkId: t.linkId } : {}),
        })),
        threadCount: r.threadCount,
        pullRequests: r.pullRequests,
        mergedPullRequests: r.mergedPullRequests,
        linesAdded: r.linesAdded,
        linesRemoved: r.linesRemoved,
        artifacts: r.artifacts,
        uncountedServers: r.uncountedServers,
        fileCount: r.fileCount,
        fileBytes: Number(r.fileBytes),
    };
}
