#!/usr/bin/env node
// Records what forge's pre-port usage cost code answered for the cases in
// this file, as golden.json. Run with the pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
'use strict';
const fs = require('fs');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <forge dist dir>');
const pricing = require(path.resolve(dist, 'ai/copilot-pricing-data.js'));
const tokenCost = require(path.resolve(dist, 'ai/copilot-token-cost.js'));
const displayed = require(path.resolve(dist, 'ai/displayed-usd-cost.js'));
const conversation = require(path.resolve(dist, 'ai/conversation-cost-estimate.js'));
const stats = require(path.resolve(dist, 'ai/token-usage-stats.js'));

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
Date.now = () => NOW;

const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));

const modelNames = [
    ...pricing.COPILOT_MODEL_PRICING.map((p) => p.modelId),
    ...pricing.COPILOT_MODEL_PRICING.map((p) => p.displayName),
    'GPT-5.3-Codex', 'gpt-5-3-codex-2026-01-15', 'gpt-5.3-codex-high', 'GPT 5.2 Codex 20260115',
    'claude-sonnet-4-6', 'claude-sonnet-4-5-20250929', 'claude-opus-4-8-xhigh', 'Claude Haiku 4 5 latest',
    'claude-opus-5-xhigh', 'claude-fable-5-1', 'claude-fable-5-1-xhigh', 'Claude Fable 5', 'gpt-6-sol-medium',
    'claude-opus-4-1-20250805', 'unknown-model', '', '   ', '---', '[1m]', 'claude-sonnet-4.6[1m]',
    'Claude Sonnet 4.6 (preview)', 'gpt-5.5-low-latest', 'gpt-5.5-2026-01-01-high', 'GPT_5_MINI',
    'o3', 'gemini-3-pro', 'grok-code-fast-1', 'auto', 'copilot (default model)', 'ÉCLAIR-5', 'gpt‐5.5',
];

const usages = [
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { inputTokens: 120000, outputTokens: 3000, cacheReadTokens: 80000, cacheWriteTokens: 10000 },
    { inputTokens: 100, outputTokens: 10, cacheReadTokens: 400, cacheWriteTokens: 50 },
    { inputTokens: 1234567, outputTokens: 7654, cacheReadTokens: 333333, cacheWriteTokens: 0 },
];
const costModels = ['gpt-5.5', 'gpt-5-mini', 'claude-sonnet-4.6', 'CLAUDE-OPUS-4.8', 'claude-opus-5', 'gpt-4.1', 'unknown-model', 'claude-haiku-4.5', 'gemini-3-pro'];

const u = (over) => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, turnCount: 1, ...over });

const conversations = [
    { defaultModel: 'gpt-5.5', turns: [{ role: 'user' }, { role: 'assistant', tokenUsage: u({ inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }) }] },
    { defaultModel: ' gpt-5.5 ', turns: [
        { role: 'user' }, { role: 'assistant', tokenUsage: u({ inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }) },
        { role: 'user', model: 'gpt-5-mini' }, { role: 'assistant', tokenUsage: u({ inputTokens: 5000, outputTokens: 300, cacheReadTokens: 4000, totalTokens: 5300 }) },
    ] },
    { turns: [{ role: 'assistant', tokenUsage: u({ inputTokens: 10, outputTokens: 1, totalTokens: 11 }) }] },
    { turns: [{ role: 'assistant', tokenUsage: u({ inputTokens: 10, outputTokens: 1, totalTokens: 11, actualUsdCost: 0.02 }) }] },
    { defaultModel: 'claude-sonnet-4.6', turns: [{ role: 'assistant', tokenUsage: u({ inputTokens: 30000, outputTokens: 900, cacheReadTokens: 20000, cacheWriteTokens: 5000, totalTokens: 30900, actualUsdCost: 0.11 }) }, { role: 'assistant', tokenUsage: u({ inputTokens: 100, outputTokens: 2, totalTokens: 102 }) }] },
    { defaultModel: 'mystery', turns: [{ role: 'assistant', tokenUsage: u({ inputTokens: 100, outputTokens: 2, totalTokens: 102 }) }, { role: 'user', model: 'gpt-5.5' }, { role: 'assistant', tokenUsage: u({ inputTokens: 100, outputTokens: 2, totalTokens: 102 }) }] },
    { defaultModel: 'gpt-5.5', turns: [{ role: 'assistant', tokenUsage: u({}) }, { role: 'tool', tokenUsage: u({ inputTokens: 5 }) }, { role: 'user', model: '   ' }] },
    { defaultModel: 'gpt-5.3-codex', turns: [{ role: 'assistant', tokenUsage: u({ inputTokens: 0, outputTokens: 0, totalTokens: 7 }) }, { role: 'assistant', tokenUsage: u({ inputTokens: 1, totalTokens: 1, actualUsdCost: 0 }) }] },
    { turns: [] },
];

const day = (iso) => iso;
const proc = (id, startTime, metadata, cumulativeTokenUsage) => ({ id, startTime, metadata, cumulativeTokenUsage });
const processes = [
    proc('a', day('2026-12-21T03:00:00.000Z'), { model: 'gpt-5.5' }, u({ inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cost: 1 })),
    proc('b', day('2026-12-21T07:30:00.000Z'), { model: 'claude-sonnet-4.6' }, u({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 400, totalTokens: 110, actualUsdCost: 0.5, turnCount: 3 })),
    proc('c', day('2026-12-20T23:30:00.000Z'), { provider: 'codex' }, u({ inputTokens: 50, outputTokens: 5, totalTokens: 55, duration: 1200 })),
    proc('d', day('2026-12-19T12:00:00.000Z'), {}, u({ inputTokens: 70, outputTokens: 7, totalTokens: 77, estimatedUsdCost: 0.3, displayedUsdCost: 0.3, displayedUsdCostSource: 'estimated', pricingSource: 'x', costBreakdown: { inputUsd: 0.1, cachedInputUsd: 0, cacheWriteUsd: 0, outputUsd: 0.2 } })),
    proc('e', day('2026-12-01T12:00:00.000Z'), { model: 'gpt-5.5' }, u({ inputTokens: 9, outputTokens: 1, totalTokens: 10, pricingUnavailable: true })),
    proc('f', day('2026-12-21T09:00:00.000Z'), { model: 'gpt-5.5' }, u({ inputTokens: 2000, outputTokens: 300, totalTokens: 2300, cost: 2, actualUsdCost: 0.01 })),
    proc('g', day('2026-12-21T10:00:00.000Z'), { model: '  ', provider: '' }, u({ inputTokens: 1, outputTokens: 1, totalTokens: 2 })),
    proc('h', day('2026-12-21T11:00:00.000Z'), { model: 'zeta' }, u({ inputTokens: 1, outputTokens: 1, totalTokens: 2 })),
];
const statsCases = [
    {},
    { days: 7 },
    { days: 1, timeZone: 'America/Los_Angeles' },
    { timeZone: 'Asia/Tokyo' },
    { timeZone: 'Not/AZone' },
    { days: 0 },
];

const golden = {
    pricingSource: pricing.COPILOT_PRICING_SOURCE,
    table: plain(pricing.COPILOT_MODEL_PRICING.map(({ source, ...rest }) => rest)),
    modelIds: modelNames.map((name) => ({
        name,
        normalized: tokenCost.normalizeCopilotModelId(name),
        priced: tokenCost.getCopilotModelPricing(name)?.modelId ?? null,
    })),
    costs: costModels.flatMap((model) => usages.map((usage) => ({ model, usage, cost: plain(tokenCost.estimateCopilotTokenCost(model, usage)) }))),
    displayed: [
        {}, { actualUsdCost: 0.5 }, { estimatedUsdCost: 0.25 }, { actualUsdCost: 0, estimatedUsdCost: 1 }, { cost: 3 },
    ].map((input) => ({ input, displayed: plain(displayed.resolveDisplayedUsdCost(input)) })),
    conversations: conversations.map((c) => ({ ...c, estimate: plain(conversation.computeConversationCostEstimate(c.turns, c.defaultModel)) })),
    stats: {
        now: NOW,
        processes,
        cases: statsCases.map((options) => {
            const { generatedAt, ...rest } = stats.aggregateTokenUsageStats(processes, options);
            return { options, result: plain(rest) };
        }),
        chats: plain(stats.aggregateChatUsage(processes)),
        sum: plain(stats.sumTokenUsage(processes.map((p) => p.cumulativeTokenUsage))),
        sumEmpty: plain(stats.sumTokenUsage([])),
    },
};

fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 2) + '\n');
console.log('wrote golden.json');
