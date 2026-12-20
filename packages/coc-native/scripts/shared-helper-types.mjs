import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

export function renderConfigSpec(data, native = false) {
    const tree = {};
    for (const leaf of data.leaves) {
        const segments = leaf.key.split('.');
        let current = tree;
        for (const segment of segments.slice(0,-1)) current = current[segment] ??= {};
        current[segments.at(-1)] = leaf;
    }
    const imports = native ? './shared-config-spec' : './setting-spec';
    const contracts = native ? './generated-config-types' : './config-types';
    const render = (node, depth) => '{\n' + Object.entries(node).map(([key,value]) => {
        if (!value.key) return `${' '.repeat(depth*4)}${JSON.stringify(key)}: ${render(value,depth+1)}`;
        const { key: leafKey, hasDefault, validator, normalizer, ...spec } = value;
        if (!hasDefault) delete spec.default;
        const fields = Object.entries(spec).map(([name,value]) => `${JSON.stringify(name)}: ${JSON.stringify(value)}`);
        if (!hasDefault) fields.push('default: undefined');
        if (validator) {
            fields[fields.findIndex(field => field.startsWith('"value":'))] =
                `"value": { ...${JSON.stringify(spec.value)}, validate: ${native ? `(value: unknown) => validateCustomSetting(${JSON.stringify(leafKey)}, value)` : `customValidator(${JSON.stringify(leafKey)})`} }`;
        }
        if (normalizer) fields.push(`normalize: ${native ? `(value: unknown) => normalizeCustomSetting(${JSON.stringify(leafKey)}, value)` : 'normalizeChatStylePromptOverrides'}`);
        const custom = data.fieldTypes[leafKey];
        const expression = `setting({ ${fields.join(', ')} }${spec.value.kind === 'enum' ? ' as const' : ''})`;
        return `${' '.repeat(depth*4)}${JSON.stringify(key)}: ${custom ? `typed<${custom}>()(${expression})` : expression}`;
    }).join(',\n') + `\n${' '.repeat((depth-1)*4)}}`;
    return '/** Generated from Rust config registry. Do not edit. */\n' +
        `import { setting, typed } from '${imports}';\n` +
        (native ? "import { validateCustomSetting, normalizeCustomSetting } from './shared-config';\n" : '') +
        `import type { ProviderModelSettings, LoggingConfig, AutoProviderRoutingConfig, ResolvedAutoProviderRoutingConfig } from '${contracts}';\n` +
        `import ${native ? 'type ' : ''}{ ${native ? '' : 'normalizeChatStylePromptOverrides, '}ChatStylePromptOverrides } from '${native ? './generated-helper-types' : '../chat-style-prompts'}';\n` +
        (native ? '' : "import { customValidator } from './config-spec';\n") +
        `export const DEFAULT_BUNDLED_SKILLS: readonly string[] = ${JSON.stringify(data.skills,null,4)};\n` +
        `export const CONFIG_SPEC = ${render(tree,1)};\n`;
}

export function renderConfigTypes(data, native = false) {
    return '/** Generated from Rust config registry contracts. Do not edit. */\n' +
        `import type { CONFIG_SPEC } from '${native ? './generated-config-spec' : './generated-config-spec'}';\n` +
        `import type { FileConfigOf, ResolvedConfigOf } from '${native ? './shared-config' : './setting-spec'}';\n` +
        data.configContracts.join('\n\n') + '\n\n' +
        'export type CLIConfig = FileConfigOf<typeof CONFIG_SPEC>;\n' +
        'export type ResolvedCLIConfig = ResolvedConfigOf<typeof CONFIG_SPEC>;\n';
}

export function renderHelperTypes(data, bindings) {
    const source = ts.createSourceFile('native-bindings.ts',bindings,ts.ScriptTarget.Latest,true);
    const names = [
        'BrowserCommand','BrowserControlElement','BrowserControlFrame','BrowserControlTab','BrowserCommandResult',
        'BrowserCommandRequest','BrowserNavigationPrompt','BrowserTakeoverState','BrowserAnnotationPayloadSelection','BrowserAnnotationComment',
        'AutoProviderAvailability','AutoProviderQuotaCheck','AutoProviderRuleDecision','AutoProviderFallbackDecision',
        'AutoProviderResolutionResult','ResolveAutoProviderOptions','UsageLimitRetryState',
        'AgentProvidersQuotaResponse','ProviderQuotaResult','ProviderQuotaType',
        'RepoEvent','RepoEventTrigger','RepoEventFilter',
        'CiFixCheck','CiFixOtherChecks',
    ];
    const declarations = names.map(name => {
        const declaration = source.statements.find(statement => ts.isInterfaceDeclaration(statement) && statement.name.text === name);
        if (!declaration) throw new Error(`Rust bindings omitted helper contract ${name}`);
        return declaration.getText(source);
    });
    return '/** Generated from Rust shared helper bindings. Do not edit. */\n' +
        Object.entries(data.constants).map(([key,value]) => {
            if (key === 'REPO_EVENT_ACTIONS' || key === 'REPO_EVENT_FILTER_FIELDS') {
                value = Object.fromEntries(['pull_request','issues','release','workflow_run'].map(kind => [kind,value[kind]]));
            }
            return `export const ${key} = ${JSON.stringify(value,null,4)} as const;`;
        }).join('\n\n') +
        '\n\n' + declarations.join('\n\n') + '\n\n' +
        "export type ConcreteAgentProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';\n" +
        "export type AutoProviderAvailabilityMap = ResolveAutoProviderOptions['providerAvailability'];\n" +
        "export type ChatStylePromptOverrides = Partial<Record<'human' | 'direct' | 'terse' | 'structured', string>>;\n";
}

export function writeSharedHelperTypes(root,binaryName) {
    const addon = createRequire(import.meta.url)(path.join(root,binaryName));
    const data = JSON.parse(addon.sharedHelperData());
    const bindings = fs.readFileSync(path.join(root,'src/native-bindings.ts'),'utf8');
    const types = renderHelperTypes(data,bindings);
    fs.writeFileSync(path.join(root,'src/generated-helper-types.ts'),types);
    fs.writeFileSync(path.resolve(root,'../coc-shared/src/coc/generated-helper-types.ts'),types);
    fs.writeFileSync(path.join(root,'src/generated-config-spec.ts'),renderConfigSpec(data,true));
    fs.writeFileSync(path.join(root,'src/generated-config-types.ts'),renderConfigTypes(data,true));
    fs.writeFileSync(path.join(root,'src/generated-setting-types.ts'),
        '/** Generated from Rust setting contracts. Do not edit. */\n' +
        "declare const LEAF: unique symbol;\nexport type AdminConfigFieldRuntime = 'live' | 'reloadable' | 'restartRequired';\n" +
        data.adminContracts.concat(data.settingContracts).join('\n\n') + '\n');
    fs.writeFileSync(path.resolve(root,'../coc-shared/src/coc/config/generated-config-spec.ts'),renderConfigSpec(data));
    fs.writeFileSync(path.resolve(root,'../coc-shared/src/coc/config/config-types.ts'),renderConfigTypes(data));
}
