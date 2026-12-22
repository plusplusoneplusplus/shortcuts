#!/usr/bin/env node
// Records what coc's pre-port preferences code answered, as golden.json:
// `packages/coc/src/server/preferences/{schema,merge-policy,repository}.ts`
// at commit 0501400688, before the Rust port. Run from anywhere inside the
// repository:
//   node generate-golden.cjs golden.json [commit]
// It reads the files with `git show <commit>:…`, transpiles them with the
// repo's esbuild, and runs the original code unmodified. The LLM tool
// registry and notes-root limit are stubbed with each case's policy, the same
// lists coc hands the native code.
//
// Every expected value is stored as `JSON.stringify` text so key order is
// compared exactly. Disk cases run in a temp dir and record the file text the
// old code wrote, or what it read back from a given file text.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || '0501400688';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));
const zod = require(require.resolve('zod', { paths: [path.join(repoRoot, 'packages/coc')] }));

const sources = {};
for (const file of ['schema', 'merge-policy', 'repository']) {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/preferences/${file}.ts`], { cwd: repoRoot, encoding: 'utf8' });
    sources[file] = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' }).code;
}

function load(policy) {
    const registry = {
        DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS: policy.defaultApprovalRequiredLlmTools,
        filterRemovedLlmToolNames: names => names.filter(n => !policy.removedLlmTools.includes(n)),
        filterApprovalRequiredLlmToolNames: names => Array.from(new Set(names.filter(n =>
            !policy.nonGateableLlmTools.includes(n) && !policy.removedLlmTools.includes(n)))),
        getEffectiveDefaultDisabledTools: () => [],
    };
    const modules = {};
    const requires = {
        zod,
        '../llm-tools/llm-tool-registry': registry,
        '../notes/notes-root-resolver': { MAX_ADDITIONAL_NOTES_ROOTS: policy.maxAdditionalNotesRoots },
        '../paths': { getRepoDataPath: (d, w, f) => path.join(d, 'repos', w, f) },
    };
    const run = file => {
        const module = { exports: {} };
        new Function('require', 'module', 'exports', sources[file])(
            id => (id === './schema' ? modules.schema : id in requires ? requires[id] : require(id)), module, module.exports);
        modules[file] = module.exports;
    };
    run('schema'); run('merge-policy'); run('repository');
    return modules;
}

const POLICIES = {
    coc: {
        removedLlmTools: ['create_bug', 'get_work_item', 'create_update_work_item'],
        nonGateableLlmTools: ['ask_user', 'suggest_follow_ups', 'react', 'update_checklist'],
        defaultApprovalRequiredLlmTools: [],
        maxAdditionalNotesRoots: 10,
    },
    gated: {
        removedLlmTools: ['old_tool'],
        nonGateableLlmTools: ['ask_user'],
        defaultApprovalRequiredLlmTools: ['run_shell', 'write_file'],
        maxAdditionalNotesRoots: 3,
    },
};
const mods = Object.fromEntries(Object.entries(POLICIES).map(([k, p]) => [k, load(p)]));

const text = v => (v === undefined ? 'undefined' : JSON.stringify(v));

// ── Inputs ────────────────────────────────────────────────────────────────
const S = n => 'x'.repeat(n);
const repoInputs = [
    null, 5, 'str', [], [1], {}, { unknown: 1 },
    { lastModel: 'gpt' }, { lastModel: null }, { lastModel: 5 }, { lastModel: '' },
    { lastModels: { task: 'a', ask: 5, note: 'n', other: 'x' } }, { lastModels: {} }, { lastModels: [] }, { lastModels: null },
    { lastModels: { ask: null } },
    { lastDepth: 'deep' }, { lastDepth: 'shallow' }, { lastEffort: 'very-low' }, { lastEffort: 'max' },
    { lastSkills: { task: 'impl', ask: ['a', '', 3, 'b'] } }, { lastSkills: { task: '', ask: 5 } }, { lastSkills: { task: [] } },
    { lastSkills: 'x' }, { lastSkills: { ask: ['x'], task: 'y', z: 1 } },
    { skillUsageMap: { impl: '2024', '': 'x', n: 5, '10': 'a', '2': 'b', z: 'c' } }, { skillUsageMap: { a: 1 } }, { skillUsageMap: [] },
    { commitSkillUsageMap: { c: 'd' } }, { commitSkillUsageMap: 'x' },
    { linkedRepoIds: ['a', '', 1, 'b', 'a'] }, { linkedRepoIds: [] }, { linkedRepoIds: 'a' },
    { scriptTemplates: [{ id: 't', name: 'n', scriptPath: 'p', args: '-x', extra: 1, pauseOnFailure: true }, { id: '', name: 'n', scriptPath: 'p' }, 5, { id: 'u', name: 'n' }, { pauseOnFailure: false, model: 'm', workingDirectory: 'w', scriptPath: 's', name: 'n', id: 'i' }] },
    { scriptTemplates: [{ id: 't', name: 'n', scriptPath: 'p', args: 5 }] }, { scriptTemplates: {} },
    { skillTemplates: [{ id: 's', model: 'm', mode: 'ask', skills: ['a', 1, ''], extra: 2 }, { id: 's2', name: 'N', model: 'm', mode: 'bad', skills: [] }, { id: 's3', model: 'm', mode: 'task', skills: 'a' }, { skills: [], mode: 'task', model: 'mm', name: 'nn', id: 'z' }] },
    { filesViewMode: 'tree' }, { filesViewMode: 'grid' },
    { notesGit: { enabled: true } }, { notesGit: { enabled: 'yes' } }, { notesGit: 'x' }, { notesGit: null },
    { notesGit: { enabled: false, autoCommit: { enabled: true, intervalMs: 1000 }, remoteUrl: '  https://x/y.git  ', branch: ' dev ' } },
    { notesGit: { enabled: false, autoCommit: { enabled: 'x' }, remoteUrl: '   ', branch: 5 } },
    { notesGit: { enabled: true, autoCommit: { enabled: true, intervalMs: 0 } } },
    { notesGit: { enabled: true, autoCommit: { enabled: true, intervalMs: 1.5, x: 1 } } },
    { notesGit: { enabled: true, autoCommit: { enabled: true, intervalMs: 2 ** 53 } } },
    { notesGit: { enabled: true, autoCommit: { enabled: true, intervalMs: 2 ** 53 - 1 } } },
    { notesGit: { enabled: true, remoteUrl: S(2048), branch: S(256) } }, { notesGit: { enabled: true, remoteUrl: S(2049), branch: S(255) } },
    { notesGit: { enabled: true, remoteUrl: '\u00a0\ufeffhttps://x\u2028\t', branch: '\u0085b\u0085' } },
    { notesGit: { branch: 'b', remoteUrl: 'r', autoCommit: { intervalMs: 5, enabled: false }, enabled: true } },
    { activityFilters: { statusFilter: 'a', typeFilter: 5 } }, { activityFilters: {} }, { activityFilters: 'x' },
    { disabledLlmTools: ['a', '', 'create_bug', 'old_tool', 'b', 'a', 4] }, { disabledLlmTools: [] }, { disabledLlmTools: 'a' },
    { approvalRequiredLlmTools: ['a', 'ask_user', 'react', 'a', 'create_bug', 'old_tool', '', 'b'] },
    { approvalOptOutLlmTools: ['mcp_call', 'run_shell', 'x', 'mcp_call', 'write_file', 3] },
    { defaultModel: 'm' }, { defaultModel: '' }, { defaultModel: S(100) }, { defaultModel: S(101) }, { defaultModel: '😀'.repeat(50) }, { defaultModel: '😀'.repeat(51) },
    { defaultModels: { task: 't', ask: '', note: S(101), schedule: 5, followUp: 'f', memory: 'm', quickAsk: 'q', bogus: 'b' } }, { defaultModels: {} }, { defaultModels: { task: S(101) } }, { defaultModels: 7 },
    { lastChatProvider: 'claude' }, { lastChatProvider: 'gemini' },
    { maxRalphIterations: 1 }, { maxRalphIterations: 200 }, { maxRalphIterations: 0 }, { maxRalphIterations: 201 }, { maxRalphIterations: 2.5 }, { maxRalphIterations: '5' },
    { additionalNotesRoots: ['a', 'b\\c\\', 'd//', '/abs', '../up', 'x/../y', '..hidden', '', 5, S(501), S(500), 'a', 'a/', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', '///', 'x/..', 'ok/..x'] },
    { additionalNotesRoots: ['😀'.repeat(250), '😀'.repeat(251), 'notes\\', 'b'] },
    { additionalNotesRoots: 'a' },
    { sync: { gitRemote: 'origin', intervalMinutes: 5 } }, { sync: { gitRemote: 5, intervalMinutes: 0 } }, { sync: {} }, { sync: 'x' }, { sync: { intervalMinutes: 3, gitRemote: 'o', x: 1 } },
    { autoPull: { enabled: true, intervalMinutes: 10 } }, { autoPull: { enabled: true, intervalMinutes: 1441 } }, { autoPull: { enabled: true, intervalMinutes: 1440 } }, { autoPull: { enabled: 1, intervalMinutes: 10 } }, { autoPull: 'x' }, { autoPull: { enabled: false } },
    { dreams: { enabled: true } }, { dreams: { enabled: 'x' } }, { dreams: {} }, { dreams: 5 },
    { enabledMcpTools: { srv: ['a', '', 3, 'b'], '': ['x'], other: 'no', empty: [], '7': ['q'] } }, { enabledMcpTools: { s: 'x' } }, { enabledMcpTools: [] },
    // Order: input order differs from schema order.
    { enabledMcpTools: { a: ['b'] }, dreams: { enabled: false }, autoPull: { intervalMinutes: 2, enabled: true }, sync: { gitRemote: 'g' }, additionalNotesRoots: ['n'], maxRalphIterations: 3, lastChatProvider: 'auto', defaultModels: { quickAsk: 'q', task: 't' }, defaultModel: 'd', approvalOptOutLlmTools: [], approvalRequiredLlmTools: ['z'], disabledLlmTools: ['y'], activityFilters: { typeFilter: 't', statusFilter: 's' }, notesGit: { enabled: true }, filesViewMode: 'flat', skillTemplates: [], scriptTemplates: [], linkedRepoIds: ['l'], commitSkillUsageMap: { c: 'c' }, skillUsageMap: { s: 's' }, lastSkills: { ask: ['a'] }, lastEffort: 'low', lastDepth: 'normal', lastModels: { note: 'n' }, lastModel: 'm', junk: true },
    // One bad strict field wipes everything.
    { lastModel: 'keep', lastDepth: 'bogus' },
    { lastModel: 'keep', notesGit: 'bad', autoPull: 'bad', dreams: 'bad' },
];

const globalInputs = [
    null, 5, [], {}, { other: 1 },
    { theme: 'dark' }, { theme: 'blue' }, { reposSidebarCollapsed: true }, { reposSidebarCollapsed: 'yes' },
    { gitGroupOrder: ['a', '', 3, 'b', 'a'] }, { gitGroupOrder: [] }, { gitGroupOrder: 'x' }, { repoTabOrder: ['r', 'r'] }, { repoTabOrder: [''] },
    { recentRemotes: ['a', 'b', 'a', 'c', 'd', 'e', 'f', 'g', 'h', 'i', '', 5] }, { recentRemotes: [] },
    { pinnedScopes: ['repo:a', 'group:b', 'repo:', 'bare', 'repo:a', 'Repo:x', 'group:\nx', 'group:x\n', 'repo:\u2028', 'repo:\u00a0', 'x repo:a', 'repo:1', 'repo:2', 'repo:3', 'repo:4', 'repo:5', 'repo:6', 'repo:7'] },
    { pinnedScopes: ['nope'] },
    { hasSeenWelcome: true }, { hasSeenWelcome: 1 },
    { onboardingProgress: { hasUsedChat: true, hasRunWorkflow: 'x', settingsVisited: false, dismissed: true, hasCompletedTour: false, extra: 1 } }, { onboardingProgress: { x: 1 } }, { onboardingProgress: [] },
    { dismissedTips: ['t', '', 't'] }, { dismissedTips: [] },
    { activityFilters: { workspace: 'w', myWorkExcludedTypes: ['a', '', 2] } }, { activityFilters: { myWorkExcludedTypes: [] } }, { activityFilters: { myWorkExcludedTypes: 'x', workspace: 3 } }, { activityFilters: 'x' },
    { diffWordWrap: false }, { diffWordWrap: null },
    { linkHandlers: { teams: false, vscode: true, '': true, onenote: 'no', '5': true } }, { linkHandlers: { a: 1 } }, { linkHandlers: [] },
    { htmlEmbed: { enabled: true, x: 1 } }, { htmlEmbed: { enabled: 'x' } }, { htmlEmbed: {} },
    { promptAutocomplete: { enabled: true } }, { promptAutocomplete: { enabled: 'x' } },
    { promptAutocomplete: { enabled: false, ai: { enabled: true, model: 'm', debounceMs: 100, timeoutMs: 10000, maxHistoryItems: 50, maxCompletionChars: 20, includeGlobalHistory: false, x: 1 } } },
    { promptAutocomplete: { enabled: false, ai: { enabled: 'x', model: '', debounceMs: 99, timeoutMs: 10001, maxHistoryItems: 0, maxCompletionChars: 501, includeGlobalHistory: 1 } } },
    { promptAutocomplete: { enabled: true, ai: { model: S(101), debounceMs: 5000.5 } } },
    { promptAutocomplete: { enabled: true, ai: 'x' } },
    { promptAutocomplete: { ai: { maxCompletionChars: 500, model: S(100) }, enabled: true } },
    { promptAutocomplete: { enabled: true, ai: { model: '😀'.repeat(50) } } }, { promptAutocomplete: { enabled: true, ai: { model: '😀'.repeat(51) } } },
    { promptAutocomplete: null, htmlEmbed: { enabled: false }, linkHandlers: { b: true }, diffWordWrap: true, activityFilters: { workspace: 'w' }, dismissedTips: ['d'], onboardingProgress: { dismissed: false }, hasSeenWelcome: false, pinnedScopes: ['group:g'], recentRemotes: ['r'], repoTabOrder: ['t'], gitGroupOrder: ['g'], reposSidebarCollapsed: false, theme: 'auto' },
];

const normalizeInputs = [
    {}, { hasSeenWelcome: true }, { hasSeenWelcome: false }, { hasSeenWelcome: true, onboardingProgress: { dismissed: true } },
    { hasSeenWelcome: true, onboardingProgress: { hasCompletedTour: true } }, { hasSeenWelcome: true, onboardingProgress: { hasCompletedTour: false, hasUsedChat: true } },
    { onboardingProgress: { hasUsedChat: true }, hasSeenWelcome: true, theme: 'dark' }, { theme: 'dark', hasSeenWelcome: true },
];

const repoMerges = [
    [undefined, {}], [undefined, { lastModel: 'm' }], [{ lastModel: 'a' }, null], [{ lastModel: 'a' }, 'x'], [{ lastModel: 'a' }, { lastDepth: 'bad' }],
    [{ lastModel: 'a', lastDepth: 'deep' }, { lastEffort: 'low', lastModel: 'b' }],
    [{ lastSkills: { task: ['a'], ask: ['b'] } }, { lastSkills: { ask: ['c'] } }],
    [{ lastSkills: { task: ['a'], ask: ['b'] } }, { lastSkills: { ask: [] } }],
    [{ lastSkills: { task: ['a'] } }, { lastSkills: { task: [] } }],
    [{}, { lastSkills: { task: [], ask: ['x'] } }],
    [{}, { lastSkills: { task: [] } }],
    [{ lastSkills: { task: [] } }, { lastModel: 'm' }],
    [{ skillUsageMap: { a: '1', b: '2' } }, { skillUsageMap: { b: '3', c: '4', '9': '5' } }],
    [{ commitSkillUsageMap: { a: '1' } }, { commitSkillUsageMap: { a: '2' } }],
    [{ lastModels: { task: 't', ask: 'a' } }, { lastModels: { ask: 'b', note: 'n' } }],
    [{ defaultModels: { task: 't', ask: 'a', quickAsk: 'q' } }, { defaultModels: { task: '', note: 'n', quickAsk: '' } }],
    [{ defaultModels: { task: 't' } }, { defaultModels: { task: '' } }],
    [{}, { defaultModels: { task: '', ask: '', memory: 'm' } }],
    [{}, { defaultModels: { schedule: '', followUp: '' } }],
    [{ defaultModel: 'x', lastModel: 'l' }, { defaultModel: '' }],
    [{ defaultModel: 'x' }, { defaultModel: 'y' }],
    [{ defaultModel: 'x' }, { defaultModel: S(101) }],
    [{ activityFilters: { statusFilter: 's', typeFilter: 't' } }, { activityFilters: { typeFilter: 'u' } }],
    [{ notesGit: { enabled: true, autoCommit: { enabled: true, intervalMs: 5 }, remoteUrl: 'r', branch: 'b' } }, { notesGit: { enabled: false, remoteUrl: '' } }],
    [{ notesGit: { enabled: true, autoCommit: { enabled: true } } }, { notesGit: { enabled: true, autoCommit: { enabled: false, intervalMs: 9 } } }],
    [{ notesGit: { enabled: true } }, { notesGit: { enabled: true, autoCommit: 'bad', branch: 'main' } }],
    [{ notesGit: { enabled: true, remoteUrl: 'r' } }, { notesGit: { enabled: true, remoteUrl: 7 } }],
    [{ linkedRepoIds: ['a'] }, { linkedRepoIds: [] }], [{ linkedRepoIds: ['a'] }, { linkedRepoIds: ['', 5] }], [{ linkedRepoIds: ['a'] }, { linkedRepoIds: ['b'] }],
    [{ sync: { gitRemote: 'a', intervalMinutes: 3 } }, { sync: { intervalMinutes: 4 } }],
    [{ sync: { gitRemote: 'a' } }, { sync: { gitRemote: 5 } }],
    [{ autoPull: { enabled: true, intervalMinutes: 3 } }, { autoPull: { enabled: true, intervalMinutes: 0 } }],
    [{ enabledMcpTools: { a: ['x'] } }, { enabledMcpTools: { b: ['y'] } }],
    [{ dreams: { enabled: true } }, { dreams: { enabled: 'x' } }],
    [{ lastModel: 'a', '5': 1 }, { maxRalphIterations: 9, lastModel: 'b' }],
    [{ skillUsageMap: { a: '1' }, lastSkills: { task: ['t'] }, defaultModels: { task: 't' }, notesGit: { enabled: false } },
        { notesGit: { enabled: true }, defaultModels: { ask: 'a' }, lastSkills: { ask: ['a'] }, skillUsageMap: { b: '2' }, filesViewMode: 'tree' }],
];

const globalMerges = [
    [undefined, {}], [undefined, { theme: 'dark' }], [{ theme: 'light' }, null], [{ theme: 'light', diffWordWrap: true }, { theme: 'dark', hasSeenWelcome: true }],
    [{ activityFilters: { workspace: 'w', myWorkExcludedTypes: ['a'] } }, { activityFilters: { workspace: 'v' } }],
    [{ activityFilters: { workspace: 'w' } }, { activityFilters: { myWorkExcludedTypes: [] } }],
    [{ promptAutocomplete: { enabled: true, ai: { model: 'a', debounceMs: 200 } } }, { promptAutocomplete: { enabled: false, ai: { debounceMs: 300 } } }],
    [{ promptAutocomplete: { enabled: true, ai: { model: 'a' } } }, { promptAutocomplete: { enabled: false } }],
    [{ promptAutocomplete: { enabled: true } }, { promptAutocomplete: { enabled: false, ai: { model: 'b' } } }],
    [{ promptAutocomplete: { enabled: true } }, { promptAutocomplete: { enabled: false } }],
    [{ promptAutocomplete: { enabled: true, ai: { model: 'a' } } }, { promptAutocomplete: { enabled: false, ai: 'bad' } }],
    [{ promptAutocomplete: { enabled: true, ai: { model: 'a' } } }, { promptAutocomplete: { enabled: false, ai: { model: '' } } }],
    [{}, { promptAutocomplete: { enabled: false, ai: { model: 'm' } } }],
    [{ linkHandlers: { a: true } }, { linkHandlers: { b: false } }],
    [{ onboardingProgress: { hasUsedChat: true } }, { onboardingProgress: { dismissed: true } }],
];

// File texts for read scenarios.
const globalFiles = [
    null, '', 'not json', '{', 'null', '5', '"x"', '[]', '{}', '{"global":null}', '{"global":5}', '{"global":[]}', '{"global":{}}',
    '{"global":{"theme":"bogus"}}', '{"global":{"theme":"dark","x":1},"other":1}',
    '{"global":{"hasSeenWelcome":true}}', '{"global":{"hasSeenWelcome":true,"onboardingProgress":{"dismissed":true}}}',
    '{"global":{"linkHandlers":{"b":true,"10":false,"2":true}}}', '\ufeff{"global":{"theme":"dark"}}',
    '{"global":{"theme":"dark"},"global":{"theme":"light"}}', '  {"global":{"theme":"dark"}}\n\n',
    '{"global":{"promptAutocomplete":{"enabled":true,"ai":{"debounceMs":1.0e3}}}}',
];
const repoFiles = [
    null, '', 'garbage', 'null', '5', '[]', '{}', '{"lastModel":"m","x":1}', '{"lastDepth":"bogus","lastModel":"m"}',
    '{"defaultModel":"d","defaultModels":{"task":"t","ask":""}}', '{"defaultModels":{"note":"n"}}', '{"defaultModel":""}',
    '{"skillUsageMap":{"b":"1","3":"x","1":"y"},"maxRalphIterations":5.0}', '{"lastModel":"a","lastModel":"b"}',
    '{"disabledLlmTools":["a","create_bug"],"approvalRequiredLlmTools":["x","ask_user"],"approvalOptOutLlmTools":["mcp_call","run_shell"]}',
];
const modes = [undefined, 'task', 'ask', 'note', 'schedule', 'followUp', 'memory', 'quickAsk'];

// Data written by writePreferences / writeRepoPreferences.
const globalWrites = [
    {}, { global: {} }, { global: { theme: 'dark', linkHandlers: { z: true, '3': false } } },
    { global: { activityFilters: { myWorkExcludedTypes: [] }, gitGroupOrder: ['a', 'b'] }, extra: [1, 2.5, 1e21, 1e-7, -0, 'é\u0001"\\\n'] },
    { global: { promptAutocomplete: { enabled: true, ai: undefined } } },
];
const repoWrites = [
    {}, { lastModel: 'm', junk: 1 }, { lastDepth: 'bad', lastModel: 'm' },
    { notesGit: { enabled: true, autoCommit: { enabled: true, intervalMs: 1000 }, remoteUrl: ' r ' }, sync: { gitRemote: 'g', intervalMinutes: 5 }, skillUsageMap: { b: 'x', '2': 'y' } },
    { scriptTemplates: [{ id: 'a', name: 'n', scriptPath: 's' }], skillTemplates: [], linkedRepoIds: [], lastSkills: { task: [] }, defaultModels: { task: '' } },
];

const cases = { policies: POLICIES, validateRepo: [], validateGlobal: [], normalizeGlobal: [], mergeRepo: [], mergeGlobal: [], readGlobal: [], readRepo: [], writeGlobal: [], writeRepo: [] };

for (const [policy, m] of Object.entries(mods)) {
    for (const input of repoInputs) cases.validateRepo.push({ policy, input: text(input), output: text(m.schema.validatePerRepoPreferences(structuredClone(input))) });
    for (const [existing, patch] of repoMerges) {
        const r = m['merge-policy'].applyRepoPreferencesPatch(structuredClone(existing), structuredClone(patch));
        cases.mergeRepo.push({ policy, existing: text(existing), patch: text(patch), preferences: text(r.preferences), returnedPatch: text(r.patch) });
    }
}
const g = mods.coc;
for (const input of globalInputs) cases.validateGlobal.push({ input: text(input), output: text(g.schema.validateGlobalPreferences(structuredClone(input))) });
for (const input of normalizeInputs) cases.normalizeGlobal.push({ input: text(input), output: text(g.schema.normalizeGlobalPreferencesForRead(structuredClone(input))) });
for (const [existing, patch] of globalMerges) {
    const r = g['merge-policy'].applyGlobalPreferencesPatch(structuredClone(existing), structuredClone(patch));
    cases.mergeGlobal.push({ existing: text(existing), patch: text(patch), preferences: text(r.preferences), returnedPatch: text(r.patch) });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-golden-'));
try {
    let n = 0;
    for (const file of globalFiles) {
        const dir = path.join(tmp, `g${n++}`);
        fs.mkdirSync(dir);
        if (file !== null) fs.writeFileSync(path.join(dir, 'preferences.json'), file);
        cases.readGlobal.push({ file, preferences: text(g.repository.readPreferences(dir)), global: text(g.repository.readGlobalPreferences(dir)) });
    }
    for (const file of repoFiles) {
        const dir = path.join(tmp, `r${n++}`);
        if (file !== null) {
            fs.mkdirSync(path.join(dir, 'repos', 'ws'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'repos', 'ws', 'preferences.json'), file);
        }
        for (const [policy, m] of Object.entries(mods)) {
            cases.readRepo.push({
                policy, file,
                preferences: text(m.repository.readRepoPreferences(dir, 'ws')),
                defaultModel: modes.map(mode => m.repository.resolveDefaultModel(dir, 'ws', mode) ?? null),
            });
        }
    }
    for (const data of globalWrites) {
        const dir = path.join(tmp, `w${n++}`, 'nested');
        g.repository.writePreferences(dir, structuredClone(data));
        cases.writeGlobal.push({ data: text(data), file: fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8') });
    }
    for (const data of repoWrites) {
        const dir = path.join(tmp, `w${n++}`);
        g.repository.writeRepoPreferences(dir, 'ws', structuredClone(data));
        cases.writeRepo.push({ policy: 'coc', data: text(data), file: fs.readFileSync(path.join(dir, 'repos', 'ws', 'preferences.json'), 'utf8') });
    }
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

fs.writeFileSync(out, JSON.stringify(cases, null, 2) + '\n');
console.log(`wrote ${out}`);
