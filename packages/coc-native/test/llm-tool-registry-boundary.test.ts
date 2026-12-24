/**
 * N-API boundary tests for the LLM tool registry.
 *
 * `rust/core/tests/llm_tool_registry.rs` pins the Rust core against the
 * TypeScript it replaced. This replays the same golden through the wrapper,
 * so tables, settings lists and summaries are compared as `JSON.stringify`
 * text (key order included) the way callers and the settings page see them.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    compactParamType,
    filterApprovalRequiredLlmToolNames,
    filterDisabledLlmTools,
    filterRemovedLlmToolNames,
    getEffectiveDefaultDisabledTools,
    getEffectiveLlmToolRegistry,
    isLlmToolApprovalGateable,
    isRemovedLlmToolName,
    isScriptableLlmTool,
    llmToolGroups,
    llmToolParameterSchemas,
    llmToolRegistry,
    llmToolSettingsList,
    summarizeToolParameters,
} from '../src/llm-tool-registry';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '../rust/core/tests/fixtures/llm_tool_registry/golden.json'), 'utf8'),
);

describe('LLM tool registry across the native boundary', () => {
    it('serves the tables byte for byte', () => {
        expect(JSON.stringify(llmToolRegistry())).toBe(golden.registryJson);
        const summaries = (schemas: Record<string, unknown>) =>
            Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, summarizeToolParameters(schema)]));
        expect(summaries(llmToolParameterSchemas())).toEqual(summaries(JSON.parse(golden.parameterSchemasJson)));
        expect(llmToolRegistry()).toBe(llmToolRegistry());
    });

    it('serves the groups', () => {
        const groups = llmToolGroups();
        expect(groups.canvas).toEqual(golden.groups.canvas);
        expect(groups.canvasExtension).toEqual(golden.groups.canvasExtension);
        expect(groups.kusto).toEqual(golden.groups.kusto);
        expect(groups.systemOne).toEqual(golden.groups.systemOne);
        expect(groups.toolScripting).toEqual(golden.groups.toolScripting);
        expect(groups.queryPullRequest).toEqual(golden.groups.queryPullRequest);
        expect(groups.chatPad).toEqual(golden.groups.chatPad);
        expect(groups.nonGateable).toEqual(golden.groups.nonGateable);
        expect(groups.defaultApprovalRequired).toEqual(golden.groups.defaultApprovalRequired);
        expect(groups.defaultDisabled).toEqual(golden.groups.defaultDisabled);
        expect(groups.removed).toEqual(['create_bug', 'get_work_item', 'create_update_work_item']);
        const copy = getEffectiveDefaultDisabledTools();
        expect(copy).toEqual(golden.groups.effectiveDefaultDisabled);
        copy.push('mutated');
        expect(getEffectiveDefaultDisabledTools()).toEqual(golden.groups.effectiveDefaultDisabled);
    });

    it('filters the registry by feature flags and builds the settings list', () => {
        for (const c of golden.effective) {
            expect(getEffectiveLlmToolRegistry(c.flags).map(t => t.name)).toEqual(c.names);
            if (c.settingsJson !== undefined) expect(JSON.stringify(llmToolSettingsList(c.flags))).toBe(c.settingsJson);
        }
        expect(getEffectiveLlmToolRegistry().map(t => t.name)).toEqual(golden.effectiveNoArgs);
        expect(getEffectiveLlmToolRegistry({ browserControlEnabled: undefined }).map(t => t.name)).toEqual(golden.effectiveNoArgs);
    });

    it('answers the name rules', () => {
        for (const c of golden.names) {
            expect(isScriptableLlmTool(c.name), c.name).toBe(c.scriptable);
            expect(isRemovedLlmToolName(c.name), c.name).toBe(c.removed);
            expect(isLlmToolApprovalGateable(c.name), c.name).toBe(c.gateable);
        }
        for (const c of golden.nameLists) {
            expect(filterRemovedLlmToolNames(c.names)).toEqual(c.withoutRemoved);
            expect(filterApprovalRequiredLlmToolNames(c.names)).toEqual(c.approvalRequired);
        }
    });

    it('filters disabled tools and keeps the caller objects', () => {
        for (const c of golden.filterDisabled) {
            const tools = c.toolNames.map((name: string) => ({ name }));
            const kept = filterDisabledLlmTools(tools, c.disabled ?? undefined);
            expect(kept.map(t => t.name)).toEqual(c.kept);
            for (const tool of kept) expect(tools).toContain(tool);
        }
    });

    it('summarizes parameter schemas', () => {
        for (const c of golden.summaries) {
            const summary = summarizeToolParameters(c.schema ?? undefined);
            expect(summary === undefined ? null : JSON.stringify(summary)).toBe(c.summaryJson);
        }
        for (const c of golden.compactTypes) {
            expect(compactParamType(c.prop ?? undefined)).toBe(c.type);
        }
    });
});
