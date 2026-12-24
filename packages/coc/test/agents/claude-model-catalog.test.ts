/**
 * Tests for findClaudeCatalogModel — bridging configured Claude model ids
 * (CLI aliases, dotted marketing ids, dashed CLI ids, provider-default
 * sentinels) to Claude CLI catalog entries.
 */
import { describe, it, expect } from 'vitest';
import { findClaudeCatalogModel } from '@plusplusoneplusplus/coc-native';

/** Mirror of the live Claude CLI initialize-response catalog shape. */
const LIVE_CATALOG = [
    {
        id: 'default',
        name: 'Default (recommended)',
        description: 'Sonnet 4.6 · Best for everyday tasks',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
    },
    {
        id: 'opus',
        name: 'Opus',
        description: 'Opus 4.8 · Most capable for complex work · ~2× usage vs Sonnet',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
    {
        id: 'haiku',
        name: 'Haiku',
        description: 'Haiku 4.5 · Fastest for quick answers',
    },
];

/** Mirror of the curated fallback catalog used when CLI discovery fails. */
const FALLBACK_CATALOG = [
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', supportedReasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
    { id: 'claude-provider-default', name: 'Claude Provider Default' },
];

describe('findClaudeCatalogModel', () => {
    // ── Family alias bridging (tier defaults vs live catalog) ───────────────

    it("matches 'sonnet' and 'opus' aliases against the fallback catalog by family", () => {
        expect(findClaudeCatalogModel(FALLBACK_CATALOG, 'sonnet')?.id).toBe('claude-sonnet-4-6');
        expect(findClaudeCatalogModel(FALLBACK_CATALOG, 'opus')?.id).toBe('claude-opus-4-7');
        expect(findClaudeCatalogModel(FALLBACK_CATALOG, 'haiku')?.id).toBe('claude-haiku-4-5');
    });

    it("resolves the 'fable' high-tier alias instead of failing 'Supported efforts: unknown'", () => {
        // Regression: the Claude high-tier default is { model: 'fable',
        // reasoningEffort: 'medium' }. 'fable' must be recognized as a family so
        // its supported efforts resolve. When the live catalog advertises no
        // fable entry, fall back to the default proxy rather than returning
        // undefined (which surfaced as 'Supported efforts: unknown').
        const match = findClaudeCatalogModel(LIVE_CATALOG, 'fable');
        expect(match?.id).toBe('default');
        expect(match?.supportedReasoningEfforts).toContain('medium');
    });

    // ── Legacy dashed/dotted ids (stored configs and process metadata) ──────
    it('matches legacy dashed CLI ids to the live catalog by family', () => {
        // Regression: the old high-tier default 'claude-opus-4-7' must resolve
        // to an opus entry so requesting xhigh validates instead of throwing
        // 'Supported efforts: unknown'.
        const match = findClaudeCatalogModel(LIVE_CATALOG, 'claude-opus-4-7');
        expect(match?.id).toBe('opus');
        expect(match?.supportedReasoningEfforts).toContain('xhigh');
    });
});
