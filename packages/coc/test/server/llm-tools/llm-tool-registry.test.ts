/**
 * Tests for the LLM tool registry, default disabled tools, and filtering utilities.
 */

import { describe, it, expect } from 'vitest';
import {
    CANVAS_EXTENSION_LLM_TOOL_NAMES,
    DEFAULT_DISABLED_LLM_TOOLS,
    getEffectiveDefaultDisabledTools,
    filterDisabledLlmTools,
    filterRemovedLlmToolNames,
    getEffectiveLlmToolRegistry,
    isScriptableLlmTool,
} from '../../../src/server/llm-tools/llm-tool-registry';

describe('isScriptableLlmTool', () => {
    it('excludes interactive, side-channel and outward-facing tools', () => {
        for (const name of ['ask_user', 'suggest_follow_ups', 'create_pull_request', 'send_message', 'browser']) {
            expect(isScriptableLlmTool(name)).toBe(false);
        }
    });
});

describe('getEffectiveDefaultDisabledTools', () => {
    it('returns the registry defaults as a fresh copy', () => {
        const first = getEffectiveDefaultDisabledTools();
        expect(first).toEqual(DEFAULT_DISABLED_LLM_TOOLS);
        first.push('suggest_follow_ups');
        expect(getEffectiveDefaultDisabledTools()).toEqual(DEFAULT_DISABLED_LLM_TOOLS);
    });
});

describe('filterRemovedLlmToolNames', () => {
    it('drops stale removed disabled-tool preferences', () => {
        expect(filterRemovedLlmToolNames([
            'suggest_follow_ups',
            'create_bug',
            'get_work_item',
            'create_update_work_item',
            'memory',
        ])).toEqual([
            'suggest_follow_ups',
            'memory',
        ]);
    });
});

describe('filterDisabledLlmTools', () => {
    const mockTools = [
        { name: 'suggest_follow_ups', handler: () => {} },
        { name: 'tavily_web_search', handler: () => {} },
        { name: 'memory', handler: () => {} },
        { name: 'sentinel_jobs', handler: () => {} },
    ];

    it('removes only explicitly disabled tools', () => {
        const filtered = filterDisabledLlmTools(mockTools, ['memory']);
        const names = filtered.map(t => t.name);
        expect(names).toContain('suggest_follow_ups');
        expect(names).toContain('tavily_web_search');
        expect(names).not.toContain('memory');
    });
});

describe('getEffectiveLlmToolRegistry', () => {
    it('hides browser by default and includes it only when its live flag is enabled', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        expect(getEffectiveLlmToolRegistry().map(tool => tool.name)).not.toContain('browser');
        expect(getEffectiveLlmToolRegistry({ browserControlEnabled: false }).map(tool => tool.name)).not.toContain('browser');
        expect(getEffectiveLlmToolRegistry({ browserControlEnabled: true }).find(tool => tool.name === 'browser')?.enabledByDefault).toBe(true);
    });

    it('includes kusto_query when kustoEnabled is true', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry({ kustoEnabled: true }).map(t => t.name);
        expect(names).toContain('kusto_query');
        expect(names).toContain('execute_kusto_query');
        expect(names).toContain('execute_kusto_command');
    });

    it('hides system_one unless llmToolSystemOneEnabled is true', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        expect(getEffectiveLlmToolRegistry().map(t => t.name)).not.toContain('system_one');
        expect(getEffectiveLlmToolRegistry({ llmToolSystemOneEnabled: false }).map(t => t.name)).not.toContain('system_one');
        expect(getEffectiveLlmToolRegistry({ llmToolSystemOneEnabled: true }).map(t => t.name)).toContain('system_one');
    });
});


describe('installed canvas extension registry gating', () => {
    it('honors explicit workspace overrides after feature filtering', () => {
        const tools = [...getEffectiveLlmToolRegistry({ canvasExtensionsEnabled: true })];
        const filtered = filterDisabledLlmTools(tools, ['manage_canvas']);
        expect(filtered.map(t => t.name)).not.toContain('manage_canvas');
        for (const name of CANVAS_EXTENSION_LLM_TOOL_NAMES.filter(name => name !== 'manage_canvas')) {
            expect(filtered.map(t => t.name)).toContain(name);
        }
        const disabledFeature = [...getEffectiveLlmToolRegistry()];
        expect(filterDisabledLlmTools(disabledFeature, []).some(t => CANVAS_EXTENSION_LLM_TOOL_NAMES.includes(t.name as any))).toBe(false);
    });
});
