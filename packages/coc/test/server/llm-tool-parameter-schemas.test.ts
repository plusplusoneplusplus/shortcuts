/**
 * Covers coc-native's display-only mirror of tool input schemas
 * (`llmToolParameterSchemas()`) against coc's tools, and the `params` summary
 * the settings list attaches to registry metadata.
 *
 * Includes a drift guard: for every tool that is cheap to construct, the
 * summary derived from the mirror must equal the summary derived from the
 * tool's live `parameters` schema, so the mirror cannot silently drift.
 */

import { describe, it, expect } from 'vitest';
import { llmToolParameterSchemas, llmToolSettingsList, summarizeToolParameters } from '@plusplusoneplusplus/coc-native';
import { LLM_TOOL_REGISTRY } from '../../src/server/llm-tools/llm-tool-registry';
import { createSuggestFollowUpsTool } from '../../src/server/llm-tools/suggest-follow-ups-tool';
import { createSearchConversationsTool } from '../../src/server/llm-tools/search-conversations-tool';
import { createGetConversationTool } from '../../src/server/llm-tools/get-conversation-tool';
import { createSendMessageTools } from '../../src/server/llm-tools/send-message-tool';
import { createScheduleWakeupTool } from '../../src/server/llm-tools/cron-tools';
import { createAskUserTool } from '../../src/server/llm-tools/ask-user-tool';
import { createCreatePullRequestTool } from '../../src/server/llm-tools/create-pull-request-tool';
import { createSystemOneTool } from '../../src/server/llm-tools/system-one-tool';
import { createMcpScriptTools } from '../../src/server/llm-tools/mcp-script-tools';
import { createRunToolScriptTool } from '../../src/server/llm-tools/run-tool-script-tool';
import { createCanvasExtensionTools, type CanvasExtensionToolsDeps } from '../../src/server/llm-tools/canvas-extension-tools';
import { createPadSetTool } from '../../src/server/llm-tools/pad-tools';
import { createQueryPullRequestTool } from '../../src/server/llm-tools/query-pull-request-tool';
import { createReactTool } from '../../src/server/llm-tools/react-tool';
import { createChecklistTool } from '../../src/server/llm-tools/checklist-tool';

/**
 * Registry tools that intentionally have no locally-declared schema and so
 * should render "parameters unavailable" rather than appear in the mirror.
 * (Currently empty — every registered tool declares a mirrored schema.)
 */
const SCHEMA_EXCLUDED_TOOLS = new Set<string>([]);
const LLM_TOOL_PARAMETER_SCHEMAS = llmToolParameterSchemas();

describe('LLM_TOOL_PARAMETER_SCHEMAS', () => {
    it('covers every registry tool except the documented exclusions', () => {
        for (const tool of LLM_TOOL_REGISTRY) {
            const inMap = Object.prototype.hasOwnProperty.call(LLM_TOOL_PARAMETER_SCHEMAS, tool.name);
            if (SCHEMA_EXCLUDED_TOOLS.has(tool.name)) {
                expect(inMap, `${tool.name} should be excluded from the schema mirror`).toBe(false);
            } else {
                expect(inMap, `${tool.name} is missing from the schema mirror`).toBe(true);
            }
        }
    });

    it('has no stale entries for tools that left the registry', () => {
        const registryNames = new Set(LLM_TOOL_REGISTRY.map(t => t.name));
        for (const name of Object.keys(LLM_TOOL_PARAMETER_SCHEMAS)) {
            expect(registryNames.has(name), `${name} in the mirror is not a registered tool`).toBe(true);
        }
    });

    it('every mirrored schema summarizes to a usable param list', () => {
        for (const [name, schema] of Object.entries(LLM_TOOL_PARAMETER_SCHEMAS)) {
            const params = summarizeToolParameters(schema);
            expect(params, `${name} should produce a param array`).toBeDefined();
            expect(Array.isArray(params)).toBe(true);
        }
    });
});

describe('settings list params', () => {
    const allFlags = {
        cronEnabled: true, canvasExtensionsEnabled: true, kustoEnabled: true,
        browserControlEnabled: true, llmToolSystemOneEnabled: true, chatPadEnabled: true,
    };
    const settingsTool = (name: string) => llmToolSettingsList(allFlags).find(tool => tool.name === name);

    it('attaches a params summary to tools that have a mirrored schema', () => {
        expect(settingsTool('suggest_follow_ups')?.params).toEqual([{ name: 'suggestions', type: '[...]', required: true }]);
    });

    it('exposes the optional Ralph entry point in delegated conversation settings', () => {
        expect(settingsTool('send_message')?.params).toContainEqual({ name: 'entryPoint', type: 'string', required: false });
    });

    it('preserves registry order and every registry field', () => {
        const result = llmToolSettingsList(allFlags);
        expect(result.map(t => t.name)).toEqual(LLM_TOOL_REGISTRY.map(t => t.name));
        result.forEach((tool, i) => expect(tool).toMatchObject(LLM_TOOL_REGISTRY[i]));
    });
});

describe('schema mirror drift guard', () => {
    // Tools whose factories are side-effect-free to construct (no fs/store
    // instantiation) so we can read their live `parameters` and compare.
    const extensionTools = createCanvasExtensionTools({
        workspaceId: 'workspace', processId: 'conversation',
        config: () => ({ canvasExtensions: { enabled: true } }),
    } as CanvasExtensionToolsDeps);
    const liveSchemas: Array<{ name: string; parameters: unknown }> = [
        ...createMcpScriptTools({} as any).filter(tool => tool.name === 'mcp_call')
            .map(tool => ({ name: tool.name, parameters: tool.parameters })),
        ...extensionTools.map(tool => ({ name: tool.name, parameters: tool.parameters })),
        { name: 'create_pull_request', parameters: createCreatePullRequestTool({} as any).tool.parameters },
        { name: 'suggest_follow_ups', parameters: createSuggestFollowUpsTool().parameters },
        { name: 'react', parameters: createReactTool().parameters },
        { name: 'update_checklist', parameters: createChecklistTool().parameters },
        { name: 'search_conversations', parameters: createSearchConversationsTool({} as any).tool.parameters },
        { name: 'get_conversation', parameters: createGetConversationTool({} as any).tool.parameters },
        { name: 'send_message', parameters: createSendMessageTools({} as any).sendMessage.parameters },
        { name: 'cancel_thread', parameters: createSendMessageTools({} as any).cancelThread.parameters },
        { name: 'scheduleWakeup', parameters: createScheduleWakeupTool({} as any).tool.parameters },
        { name: 'ask_user', parameters: createAskUserTool({} as any).tool.parameters },
        { name: 'system_one', parameters: createSystemOneTool({} as any).tool.parameters },
        { name: 'run_tool_script', parameters: createRunToolScriptTool({ tools: [] }).tool.parameters },
        { name: 'pad_set', parameters: createPadSetTool({ dataDir: '', workspaceId: 'workspace', processId: 'conversation' }).tool.parameters },
        { name: 'query_pull_request', parameters: createQueryPullRequestTool({} as any).tool.parameters },
    ];

    it.each(liveSchemas)('mirror for $name matches the live tool schema summary', ({ name, parameters }) => {
        const mirrored = summarizeToolParameters(LLM_TOOL_PARAMETER_SCHEMAS[name]);
        const live = summarizeToolParameters(parameters);
        expect(live).toBeDefined();
        expect(mirrored).toEqual(live);
    });
});
