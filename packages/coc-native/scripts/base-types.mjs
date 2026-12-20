import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const FUNCTIONS = [
    'toForwardSlashes', 'isWindowsDrivePath', 'isLinuxAbsolutePath', 'isWslUncPath',
    'getWslUncRoot', 'parseWslUncPath', 'trimTrailingPathSeparators', 'windowsPathToWslPath',
    'toNativePath', 'toWslUncPath', 'mapSystemErrorCode',
    'resolveWorkspaceExecutionContext', 'translatePathForExecution', 'translatePathForHostFilesystem',
    'resolvePathInExecutionContext', 'resolvePathForHostFilesystem', 'normalizeExecutionPath',
    'isWithinDirectory', 'buildWslCommandArgs', 'normalizeWslExecutionPath', 'getWslExecutablePath',
    'getDefaultWslDistro', 'clearWorkspaceExecutionCaches', 'getDefaultWslDistroAsync',
    'warmWslDistroCache', 'resolveWorkspaceExecutionContextAsync', 'translatePathForHostFilesystemAsync',
    'resolvePathForHostFilesystemAsync', 'normalizeExecutionPathAsync', 'isWslExecutionContext', 'isWslPath',
];
const BANNER = '/** Generated from coc-base and the Rust N-API bindings by build:native:core. Do not edit. */\n\n';

export function renderBaseTypes(bindings) {
    const source = ts.createSourceFile('native-bindings.ts', bindings, ts.ScriptTarget.Latest, true);
    function declaration(name, guard) {
        const node = source.statements.find(node => guard(node) && node.name?.text === name);
        if (!node) throw new Error(`Rust bindings omitted base declaration ${name}`);
        return node;
    }
    const enums = ['ErrorCode', 'WorkflowErrorCode'].map(name => {
        const node = declaration(name, ts.isEnumDeclaration);
        const values = node.members.map(member => {
            if (!member.initializer || !ts.isStringLiteral(member.initializer)) {
                throw new Error(`Rust ${name} is not a string enum`);
            }
            const wire = member.initializer.text;
            if (!/^[A-Z][A-Z_]*$/.test(wire)) throw new Error(`Invalid ${name} wire code ${wire}`);
            return `    ${wire}: ${JSON.stringify(wire)},`;
        });
        return `export const ${name} = {\n${values.join('\n')}\n} as const;\n\n` +
            `export type ${name}Type = typeof ${name}[keyof typeof ${name}];`;
    }).join('\n\n');
    const types = ['WindowsExecutionContext', 'WslExecutionContext', 'WslUncPath']
        .map(name => `export type ${name} = Bindings.${declaration(name, ts.isInterfaceDeclaration).name.text};`)
        .join('\n');
    const forwards = FUNCTIONS.map(name => {
        const node = declaration(name, ts.isFunctionDeclaration);
        if (node.type && ts.isTypePredicateNode(node.type)) {
            const args = node.parameters.map(parameter => parameter.name.getText(source)).join(', ');
            return `export const ${name}: typeof Bindings.${name} = (${args}): ${node.type.getText(source)} => loadNativeBase().${name}(${args});`;
        }
        return `export const ${name}: typeof Bindings.${name} = (...args) => loadNativeBase().${name}(...args);`;
    }).join('\n\n');
    return {
        native: BANNER + `import { loadNativeBase } from './base';\nimport type * as Bindings from './native-bindings';\n\n` +
            enums + '\n\n' + types + '\n' +
            'export type WorkspaceExecutionContext = WindowsExecutionContext | WslExecutionContext;\n\n' + forwards + '\n',
        codes: BANNER + `import { mapSystemErrorCode } from '@plusplusoneplusplus/coc-native';\n\n` +
            enums + '\n\nexport { mapSystemErrorCode };\n',
        functions: BANNER + `export const BASE_FUNCTIONS = ${JSON.stringify(FUNCTIONS, null, 4)} as const;\n`,
    };
}

export function writeBaseTypes(packageRoot) {
    const rendered = renderBaseTypes(fs.readFileSync(path.join(packageRoot, 'src/native-bindings.ts'), 'utf8'));
    fs.writeFileSync(path.join(packageRoot, 'src/generated-base.ts'), rendered.native);
    fs.writeFileSync(path.join(packageRoot, 'src/generated-base-functions.ts'), rendered.functions);
    fs.writeFileSync(path.resolve(packageRoot, '../coc-core/src/errors/generated-codes.ts'), rendered.codes);
}
