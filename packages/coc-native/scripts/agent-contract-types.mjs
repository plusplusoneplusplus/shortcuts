import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const TYPES = [
    'AiInvocationResult', 'UserInputRequest', 'UserInputResponse', 'TokenCostBreakdown', 'TokenUsage',
    'SystemMessageConfig', 'Attachment', 'ToolEvent', 'McpOAuthEvent', 'ProviderCompactionEvent',
    'SdkAvailabilityResult', 'IModelInfo', 'IAvailabilityResult', 'IInvocationResult',
    'RewindResult', 'CompactResult', 'PrewarmOptions',
];
const ENUMS = [
    'AgentAttachmentKind', 'AgentCompactionExecution', 'AgentCompactionPhase',
    'AgentCompactionTrigger', 'AgentCostSource', 'AgentMessageMode', 'AgentToolEventKind',
];

export function renderAgentContractTypes(bindings) {
    const source = ts.createSourceFile('native-bindings.ts', bindings, ts.ScriptTarget.Latest, true);
    const enums = ENUMS.map(name => {
        const declaration = source.statements.find(statement =>
            ts.isEnumDeclaration(statement) && statement.name.text === name);
        if (!declaration || declaration.members.some(member =>
            !member.initializer || !ts.isStringLiteral(member.initializer))) {
            throw new Error(`Rust bindings omitted agent contract string enum ${name}`);
        }
        return `type ${name} = ${declaration.members.map(member => member.initializer.getText(source)).join(' | ')};`;
    });
    const declarations = TYPES.map(name => {
        const declaration = source.statements.find(statement =>
            ts.isInterfaceDeclaration(statement) && statement.name.text === name);
        if (!declaration) throw new Error(`Rust bindings omitted agent contract type ${name}`);
        const text = declaration.getFullText(source).trim();
        const publicName = {
            AiInvocationResult: 'AIInvocationResult',
            SdkAvailabilityResult: 'SDKAvailabilityResult',
        }[name] ?? name;
        return text.replace(`interface ${name}`, `interface ${publicName}`);
    });
    return '/** Generated from coc-native Rust bindings by build:native:core. Do not edit. */\n\n' +
        [...enums, ...declarations].join('\n\n') + '\n';
}

export function writeAgentContractTypes(packageRoot) {
    const bindings = fs.readFileSync(path.join(packageRoot, 'src/native-bindings.ts'), 'utf8');
    const destination = path.resolve(packageRoot, '../coc-agent-sdk/src/generated-agent-contract.ts');
    fs.writeFileSync(destination, renderAgentContractTypes(bindings));
}
