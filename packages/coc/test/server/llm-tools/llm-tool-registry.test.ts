/**
 * Tests for the LLM tool registry, default disabled tools, and filtering utilities.
 */

import { describe, it, expect } from 'vitest';
import {
    LLM_TOOL_REGISTRY,
    CANVAS_EXTENSION_LLM_TOOL_NAMES,
    CANVAS_LLM_TOOL_NAMES,
    DEFAULT_DISABLED_LLM_TOOLS,
    getEffectiveDefaultDisabledTools,
    filterDisabledLlmTools,
    filterRemovedLlmToolNames,
    getEffectiveLlmToolRegistry,
    isScriptableLlmTool,
} from '../../../src/server/llm-tools/llm-tool-registry';

describe('isScriptableLlmTool', () => {
    it('allows registered tools by default, including nested run_tool_script', () => {
        for (const name of ['search_conversations', 'get_conversation', 'read_canvas', 'system_one', 'run_tool_script']) {
            expect(isScriptableLlmTool(name)).toBe(true);
        }
    });

    it('excludes interactive, side-channel and outward-facing tools', () => {
        for (const name of ['ask_user', 'suggest_follow_ups', 'create_pull_request', 'send_to_conversation', 'browser', 'sentinel_jobs']) {
            expect(isScriptableLlmTool(name)).toBe(false);
        }
    });

    it('excludes tools outside the registry', () => {
        for (const name of ['submit_scrub_findings', 'add_diff_comment', 'resolve_comment', 'sentinel_todos', 'cron']) {
            expect(isScriptableLlmTool(name)).toBe(false);
        }
    });
});

describe('run_tool_script registry gating', () => {
    it.each(['run_tool_script', 'mcp_call'])('%s is advertised only when the tool scripting flag is on', (name) => {
        expect(getEffectiveLlmToolRegistry().map(t => t.name)).not.toContain(name);
        expect(getEffectiveLlmToolRegistry({ toolScriptingEnabled: true }).find(t => t.name === name))
            .toMatchObject({ enabledByDefault: true });
    });
});

describe('query_pull_request registry gating', () => {
    it('is advertised only when the query pull request flag is on', () => {
        expect(getEffectiveLlmToolRegistry().map(t => t.name)).not.toContain('query_pull_request');
        expect(getEffectiveLlmToolRegistry({ queryPullRequestToolEnabled: false }).map(t => t.name)).not.toContain('query_pull_request');
        expect(getEffectiveLlmToolRegistry({ queryPullRequestToolEnabled: true }).find(t => t.name === 'query_pull_request'))
            .toMatchObject({ enabledByDefault: true });
    });

    it('is scriptable because it is read-only', () => {
        expect(isScriptableLlmTool('query_pull_request')).toBe(true);
    });
});

describe('LLM_TOOL_REGISTRY', () => {
    it('contains all expected tools', () => {
        const names = LLM_TOOL_REGISTRY.map(t => t.name);
        expect(names).toContain('suggest_follow_ups');
        expect(names).toContain('search_conversations');
        expect(names).toContain('get_conversation');
        expect(names).toContain('ask_user');
        expect(names).toContain('send_to_conversation');
        expect(names).not.toContain('get_work_item');
        expect(names).not.toContain('create_update_work_item');
        expect(names).not.toContain('create_work_item');
        expect(names).not.toContain('update_work_item');
        expect(names).not.toContain('create_bug');
        expect(names).not.toContain('memory');
        expect(names).toContain('tavily_web_search');
    });

    it('has unique tool names', () => {
        const names = LLM_TOOL_REGISTRY.map(t => t.name);
        expect(new Set(names).size).toBe(names.length);
    });

    it('each tool has required metadata fields', () => {
        for (const tool of LLM_TOOL_REGISTRY) {
            expect(tool.name).toBeTruthy();
            expect(tool.label).toBeTruthy();
            expect(tool.description).toBeTruthy();
            expect(typeof tool.enabledByDefault).toBe('boolean');
        }
    });

    it('tavily_web_search is disabled by default', () => {
        const tavily = LLM_TOOL_REGISTRY.find(t => t.name === 'tavily_web_search');
        expect(tavily).toBeDefined();
        expect(tavily!.enabledByDefault).toBe(false);
    });

    it.each(['sentinel_jobs'])('%s is disabled by default', name => {
        expect(LLM_TOOL_REGISTRY.find(t => t.name === name)?.enabledByDefault).toBe(false);
        expect(getEffectiveDefaultDisabledTools()).toContain(name);
    });

    it('send_to_conversation is enabled by default', () => {
        const entry = LLM_TOOL_REGISTRY.find(t => t.name === 'send_to_conversation');
        expect(entry).toBeDefined();
        expect(entry!.enabledByDefault).toBe(true);
        // Exactly one registry entry named send_to_conversation.
        expect(LLM_TOOL_REGISTRY.filter(t => t.name === 'send_to_conversation')).toHaveLength(1);
    });

    it('all other tools are enabled by default', () => {
        const optIn = new Set(['tavily_web_search', 'sentinel_jobs']);
        const enabledByDefaultTools = LLM_TOOL_REGISTRY.filter(t => !optIn.has(t.name));
        for (const tool of enabledByDefaultTools) {
            expect(tool.enabledByDefault).toBe(true);
        }
    });
});

describe('DEFAULT_DISABLED_LLM_TOOLS', () => {
    it('contains tavily_web_search', () => {
        expect(DEFAULT_DISABLED_LLM_TOOLS).toContain('tavily_web_search');
    });

    it('does not contain the enabled-by-default send_to_conversation tool', () => {
        expect(DEFAULT_DISABLED_LLM_TOOLS).not.toContain('send_to_conversation');
    });

    it('does not contain enabled-by-default tools', () => {
        for (const tool of LLM_TOOL_REGISTRY.filter(t => t.enabledByDefault)) {
            expect(DEFAULT_DISABLED_LLM_TOOLS).not.toContain(tool.name);
        }
    });
});

describe('getEffectiveDefaultDisabledTools', () => {
    it('disables web search tools and never the removed work-item tools', () => {
        expect(getEffectiveDefaultDisabledTools()).toContain('tavily_web_search');
        expect(getEffectiveDefaultDisabledTools()).not.toContain('get_work_item');
        expect(getEffectiveDefaultDisabledTools()).not.toContain('create_update_work_item');
        expect(getEffectiveDefaultDisabledTools()).not.toContain('create_bug');
    });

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

    it('filters out disabled-by-default tools when disabledList is undefined', () => {
        const filtered = filterDisabledLlmTools(mockTools, undefined);
        const names = filtered.map(t => t.name);
        expect(names).toContain('suggest_follow_ups');
        expect(names).toContain('memory');
        expect(names).not.toContain('tavily_web_search');
        expect(names).not.toContain('sentinel_jobs');
    });

    it('keeps all tools when disabled list is empty', () => {
        const filtered = filterDisabledLlmTools(mockTools, []);
        expect(filtered).toHaveLength(mockTools.length);
    });

    it('removes only explicitly disabled tools', () => {
        const filtered = filterDisabledLlmTools(mockTools, ['memory']);
        const names = filtered.map(t => t.name);
        expect(names).toContain('suggest_follow_ups');
        expect(names).toContain('tavily_web_search');
        expect(names).not.toContain('memory');
    });

    it('handles empty tools array', () => {
        const filtered = filterDisabledLlmTools([], ['memory']);
        expect(filtered).toHaveLength(0);
    });

    it('preserves tool objects by reference', () => {
        const filtered = filterDisabledLlmTools(mockTools, ['tavily_web_search']);
        expect(filtered[0]).toBe(mockTools[0]);
        expect(filtered[1]).toBe(mockTools[2]);
    });

    it('removes stale removed tools even when explicitly enabled', () => {
        const filtered = filterDisabledLlmTools([
            { name: 'suggest_follow_ups', handler: () => {} },
            { name: 'create_bug', handler: () => {} },
            { name: 'get_work_item', handler: () => {} },
            { name: 'create_update_work_item', handler: () => {} },
        ], []);

        expect(filtered.map(t => t.name)).toEqual(['suggest_follow_ups']);
    });
});

describe('getEffectiveLlmToolRegistry', () => {
    it('filters out scheduleWakeup when cronEnabled is false', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry({ cronEnabled: false }).map(t => t.name);
        expect(names).not.toContain('scheduleWakeup');
    });

    it('filters out scheduleWakeup when cronEnabled is omitted (default off)', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry().map(t => t.name);
        expect(names).not.toContain('scheduleWakeup');
    });

    it('includes scheduleWakeup when cronEnabled is true', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry({ cronEnabled: true, canvasEnabled: true, canvasExtensionsEnabled: true, kustoEnabled: true, llmToolSystemOneEnabled: true, browserControlEnabled: true }).map(t => t.name);
        expect(names).toContain('scheduleWakeup');
        // Should equal the full registry length when all flags on
        expect(getEffectiveLlmToolRegistry({ cronEnabled: true, canvasEnabled: true, canvasExtensionsEnabled: true, kustoEnabled: true, llmToolSystemOneEnabled: true, browserControlEnabled: true, toolScriptingEnabled: true, queryPullRequestToolEnabled: true, chatPadEnabled: true })).toHaveLength(LLM_TOOL_REGISTRY.length);
    });

    it('no longer advertises the removed excalidraw tools regardless of flags', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry({ cronEnabled: true, canvasEnabled: true }).map(t => t.name);
        expect(names).not.toContain('create_or_update_excalidraw');
        expect(names).not.toContain('read_excalidraw');
    });

    it('returns registry minus feature-gated entries when all off', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        // Wakeup, three artifact and canvas-read tools, three installed-extension tools, three Kusto tools, System One, browser, run_tool_script, mcp_call, query_pull_request and pad_set are feature-gated.
        expect(getEffectiveLlmToolRegistry({ cronEnabled: false, canvasEnabled: false, kustoEnabled: false, llmToolSystemOneEnabled: false })).toHaveLength(LLM_TOOL_REGISTRY.length - 17);
    });

    it('hides browser by default and includes it only when its live flag is enabled', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        expect(getEffectiveLlmToolRegistry().map(tool => tool.name)).not.toContain('browser');
        expect(getEffectiveLlmToolRegistry({ browserControlEnabled: false }).map(tool => tool.name)).not.toContain('browser');
        expect(getEffectiveLlmToolRegistry({ browserControlEnabled: true }).find(tool => tool.name === 'browser')?.enabledByDefault).toBe(true);
    });

    it('filters out canvas tools when canvasEnabled is false', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry({ canvasEnabled: false }).map(t => t.name);
        expect(names).not.toContain('write_artifact');
        expect(names).not.toContain('read_artifact');
        expect(names).not.toContain('read_canvas');
        expect(names).not.toContain('extension_canvas');
    });

    it('includes canvas tools when canvasEnabled is true', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry({ canvasEnabled: true }).map(t => t.name);
        expect(names).toContain('write_artifact');
        expect(names).toContain('read_artifact');
        expect(names).toContain('read_canvas');
        expect(names).not.toContain('write_canvas');
        expect(names).not.toContain('extension_canvas');
        const extensionNames = getEffectiveLlmToolRegistry({ canvasEnabled: false, canvasExtensionsEnabled: true }).map(t => t.name);
        expect(extensionNames).toContain('extension_canvas');
    });

    it('filters out kusto_query when kustoEnabled is false', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry({ kustoEnabled: false }).map(t => t.name);
        expect(names).not.toContain('kusto_query');
        expect(names).not.toContain('execute_kusto_query');
        expect(names).not.toContain('execute_kusto_command');
    });

    it('filters out kusto_query when kustoEnabled is omitted (default off)', async () => {
        const { getEffectiveLlmToolRegistry } = await import('../../../src/server/llm-tools/llm-tool-registry');
        const names = getEffectiveLlmToolRegistry({ cronEnabled: true, canvasEnabled: true }).map(t => t.name);
        expect(names).not.toContain('kusto_query');
        expect(names).not.toContain('execute_kusto_query');
        expect(names).not.toContain('execute_kusto_command');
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

    it('enables system_one by default per repo', async () => {
        const { DEFAULT_DISABLED_LLM_TOOLS } = await import('../../../src/server/llm-tools/llm-tool-registry');
        expect(LLM_TOOL_REGISTRY.find(t => t.name === 'system_one')?.enabledByDefault).toBe(true);
        expect(DEFAULT_DISABLED_LLM_TOOLS).not.toContain('system_one');
    });
});


describe('installed canvas extension registry gating', () => {
    it.each([undefined, false, true])('uses its own flag when canvasEnabled is %s', canvasEnabled => {
        for (const canvasExtensionsEnabled of [undefined, false, true]) {
            const names = getEffectiveLlmToolRegistry({ canvasEnabled, canvasExtensionsEnabled }).map(t => t.name);
            for (const name of CANVAS_EXTENSION_LLM_TOOL_NAMES) {
                expect(names.includes(name)).toBe(canvasExtensionsEnabled === true);
            }
            for (const name of CANVAS_LLM_TOOL_NAMES) {
                expect(names.includes(name)).toBe(canvasEnabled === true);
            }
        }
    });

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
