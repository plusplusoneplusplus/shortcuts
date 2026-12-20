import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ENUMS = ['ReasoningEffort', 'DeliveryMode'];
const INTERFACES = [
    'ModelBillingTokenPricesLongContext', 'ModelBillingTokenPrices', 'ModelBilling', 'ModelPolicy',
    'ModelSupports', 'ModelLimits', 'ModelCapabilities', 'ModelInfo',
    'ReasoningModelSupports', 'ReasoningModelCapabilities', 'ReasoningModelMetadata',
    'ResolveReasoningEffortOptions', 'ResolvedReasoningSelection',
];

export function renderSharedModelTypes(bindings) {
    const source = ts.createSourceFile('native-bindings.ts', bindings, ts.ScriptTarget.Latest, true);
    const enums = ENUMS.map(name => {
        const declaration = source.statements.find(statement =>
            ts.isEnumDeclaration(statement) && statement.name.text === name);
        if (!declaration || declaration.members.some(member =>
            !member.initializer || !ts.isStringLiteral(member.initializer))) {
            throw new Error(`Rust bindings omitted shared model string enum ${name}`);
        }
        const values = declaration.members.map(member => member.initializer.getText(source));
        return { name, values };
    });
    const declarations = INTERFACES.map(name => {
        const declaration = source.statements.find(statement =>
            ts.isInterfaceDeclaration(statement) && statement.name.text === name);
        if (!declaration) throw new Error(`Rust bindings omitted shared model type ${name}`);
        return declaration.getText(source);
    });
    return `/** Generated from coc-native's Rust bindings by build:native:core. Do not edit. */\n\n` +
        enums.map(({ name, values }) => `export type ${name} = ${values.join(' | ')};`).join('\n\n') +
        `\n\nexport const KNOWN_REASONING_EFFORTS = [${enums[0].values.join(', ')}] as const;\n\n` +
        declarations.join('\n\n') + '\n';
}

export function writeSharedModelTypes(packageRoot) {
    const bindings = fs.readFileSync(path.join(packageRoot, 'src/native-bindings.ts'), 'utf8');
    const generated = renderSharedModelTypes(bindings);
    for (const destination of [
        path.join(packageRoot, 'src/generated-model-types.ts'),
        path.resolve(packageRoot, '../coc-shared/src/models/generated-types.ts'),
    ]) {
        fs.writeFileSync(destination, generated);
    }
}
