#!/usr/bin/env node
// Records what coc's pre-port LLM tool registry answered (the toggleable tool
// table, its feature groups, the settings resolution helpers and the
// parameter-summary mirror) as golden.json. Bundle the pre-port modules
// `packages/coc/src/server/llm-tools/{llm-tool-registry,llm-tool-parameters,
// llm-tool-parameter-schemas}.ts` into one CommonJS file (esbuild, with
// `@plusplusoneplusplus/*` external) and run:
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs <bundle.cjs>
'use strict';
const fs = require('fs');
const path = require('path');

const bundle = process.argv[2];
if (!bundle) throw new Error('usage: generate-golden.cjs <pre-port bundle.cjs>');
const m = require(path.resolve(bundle));

const plain = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

const FLAG_NAMES = ['cronEnabled', 'canvasExtensionsEnabled', 'kustoEnabled', 'browserControlEnabled', 'llmToolSystemOneEnabled', 'chatPadEnabled'];
const flagCombos = [];
for (let bits = 0; bits < 1 << FLAG_NAMES.length; bits++) {
    const flags = {};
    FLAG_NAMES.forEach((name, i) => { flags[name] = (bits & (1 << i)) !== 0; });
    flagCombos.push(flags);
}
// Settings list exactly as `llm-tools-config-ops.ts` built it.
const settingsList = (flags) => m.withToolParameterMetadata(m.getEffectiveLlmToolRegistry(flags))
    .map(tool => ({ ...tool, approvalGateable: m.isLlmToolApprovalGateable(tool.name) }));

const registryNames = m.LLM_TOOL_REGISTRY.map(t => t.name);
const probeNames = [
    ...registryNames, 'create_bug', 'get_work_item', 'create_update_work_item', 'resolve_comment',
    'add_diff_comment', 'unknown_tool', '', 'Browser', 'ASK_USER', ' react', 'mcp_call ', '__proto__', 'constructor',
];

const nameLists = [
    [], ['browser'], ['create_bug'], ['create_bug', 'get_work_item', 'create_update_work_item'],
    ['ask_user', 'react', 'suggest_follow_ups', 'update_checklist'],
    ['send_message', 'send_message', 'ask_user', 'create_bug', 'mcp_call', 'mcp_call', 'unknown', ''],
    ['tavily_web_search', 'kusto_query', 'react', 'kusto_query', 'browser'],
    registryNames, [...registryNames].reverse(),
];
const disabledLists = [undefined, ...nameLists, ['tavily_web_search'], ['resolve_comment', 'add_diff_comment']];
const toolNameSets = [
    registryNames,
    [...registryNames, 'resolve_comment', 'add_diff_comment', 'create_bug', 'get_work_item', 'create_update_work_item', 'unknown'],
    ['create_bug', 'tavily_web_search', 'tavily_web_search', 'react', ''],
    [],
];

const schemaCases = [
    undefined, null, 'nope', 42, true, [], [{ type: 'object' }], {},
    { type: 'object' }, { type: 'object', properties: {} }, { type: 'object', properties: [] },
    { type: 'object', properties: null }, { type: 'string' }, { type: ['object', 'null'] },
    { type: ['null', 'object'], properties: { a: { type: 'string' } } }, { type: 'array', items: {} },
    { properties: { a: {} } }, { properties: 'x' }, { type: 'object', properties: 'x' },
    { type: 7, properties: { a: { type: 'number' } } },
    {
        type: 'object',
        properties: {
            s: { type: 'string' }, n: { type: 'number' }, b: { type: 'boolean' }, i: { type: 'integer' },
            o: { type: 'object', properties: { x: { type: 'string' } } }, oi: { properties: {} },
            a: { type: 'array', items: { type: 'string' } }, ai: { items: { type: 'number' } }, an: { items: null },
            u: { type: ['string', 'null'] }, un: { type: ['null', 'number'] }, uo: { type: ['null', 'object'] },
            ua: { type: ['array'] }, onlyNull: { type: ['null'] }, empty: { type: [] }, nonStr: { type: [1, 'null', 'x'] },
            e: { enum: ['a', 'b'] }, se: { type: 'string', enum: ['a'] }, eo: { enum: 'x' },
            d: { description: 'no type here' }, z: {}, str: 'nope', nul: null, arr: [1], num: 5,
            anyOf: { anyOf: [{ type: 'integer' }, { type: 'array', items: { type: 'integer' } }] },
            typeObj: { type: { nested: true } }, emptyType: { type: '' }, nullType: { type: null },
            '': { type: 'string' }, 'with space': { type: 'boolean' }, ü: { type: 'string' }, '10': { type: 'number' }, '2': { type: 'string' },
        },
        required: ['s', 'a', 'missing', 7, null, 'ü', '', '10'],
    },
    { type: 'object', properties: { a: { type: 'string' } }, required: 'a' },
    { type: 'object', properties: { a: { type: 'string' } }, required: { a: true } },
    { properties: { b: { type: 'string' }, a: { type: 'number' } }, required: ['a', 'a'] },
    ...Object.values(m.LLM_TOOL_PARAMETER_SCHEMAS),
];
const propCases = [
    undefined, null, 'nope', 0, false, [], [{ type: 'string' }], {}, { type: 'string' }, { type: 'object' },
    { type: 'array' }, { type: ['string', 'null'] }, { type: ['null'] }, { type: [] }, { type: [null, 3, 'x'] },
    { properties: {} }, { properties: [] }, { properties: null }, { items: null }, { items: false }, { enum: [] },
    { enum: 'x' }, { type: 'string', enum: ['a'] }, { type: '' }, { type: 3 }, { description: 'd' },
    { type: 'object', items: {} }, { type: 'array', properties: {} }, { properties: {}, items: {}, enum: [] },
];

const golden = {
    registryJson: JSON.stringify(m.LLM_TOOL_REGISTRY),
    parameterSchemasJson: JSON.stringify(m.LLM_TOOL_PARAMETER_SCHEMAS),
    groups: {
        canvas: [...m.CANVAS_LLM_TOOL_NAMES],
        canvasExtension: [...m.CANVAS_EXTENSION_LLM_TOOL_NAMES],
        kusto: [...m.KUSTO_LLM_TOOL_NAMES],
        systemOne: [...m.SYSTEM_ONE_LLM_TOOL_NAMES],
        toolScripting: [...m.TOOL_SCRIPTING_LLM_TOOL_NAMES],
        queryPullRequest: [...m.QUERY_PULL_REQUEST_LLM_TOOL_NAMES],
        chatPad: [...m.CHAT_PAD_LLM_TOOL_NAMES],
        defaultDisabled: [...m.DEFAULT_DISABLED_LLM_TOOLS],
        effectiveDefaultDisabled: m.getEffectiveDefaultDisabledTools(),
        nonGateable: [...m.NON_GATEABLE_LLM_TOOLS],
        defaultApprovalRequired: [...m.DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS],
    },
    effective: flagCombos.map((flags, bits) => ({
        flags,
        names: m.getEffectiveLlmToolRegistry(flags).map(t => t.name),
        // The full settings list for no flags, every flag and each flag alone.
        ...((bits & (bits - 1)) === 0 || bits === flagCombos.length - 1
            ? { settingsJson: JSON.stringify(settingsList(flags)) } : {}),
    })),
    effectiveNoArgs: m.getEffectiveLlmToolRegistry().map(t => t.name),
    names: probeNames.map(name => ({
        name,
        scriptable: m.isScriptableLlmTool(name),
        removed: m.isRemovedLlmToolName(name),
        gateable: m.isLlmToolApprovalGateable(name),
    })),
    nameLists: nameLists.map(names => ({
        names,
        withoutRemoved: m.filterRemovedLlmToolNames(names),
        approvalRequired: m.filterApprovalRequiredLlmToolNames(names),
    })),
    filterDisabled: disabledLists.flatMap(disabled => toolNameSets.map(toolNames => ({
        disabled: plain(disabled),
        toolNames,
        kept: m.filterDisabledLlmTools(toolNames.map(name => ({ name })), disabled).map(t => t.name),
    }))),
    summaries: schemaCases.map(schema => ({ schema: plain(schema), summaryJson: JSON.stringify(m.summarizeToolParameters(schema)) ?? null })),
    compactTypes: propCases.map(prop => ({ prop: plain(prop), type: m.compactParamType(prop) })),
};

const out = path.join(__dirname, 'golden.json');
fs.writeFileSync(out, `${JSON.stringify(golden, null, 2)}\n`);
console.log(`wrote ${out}`);
