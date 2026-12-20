import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const TYPES = ['TaskTypeDef','CommitChatContext','PullRequestChatContext','StoppedChatResumeState','RestartResumeState','ResidualTask','ChecklistStep','Checklist','ChecklistToolCall'];
export function renderRuntimeConstants(constants, bindings) {
    const source = ts.createSourceFile('native-bindings.ts', bindings, ts.ScriptTarget.Latest, true);
    const types = TYPES.map(name => {
        const declaration = source.statements.find(statement => ts.isInterfaceDeclaration(statement) && statement.name.text === name);
        if (!declaration) throw new Error(`Rust bindings omitted runtime type ${name}`);
        return declaration.getText(source);
    });
    return '/** Generated from Rust runtime helpers. Do not edit. */\n\n' +
        Object.entries(constants).filter(([name]) => name !== 'taskOrder').map(([name, value]) => {
            if (name === 'TaskDefs') value = Object.fromEntries(constants.taskOrder.map(key => [key, value[key]]));
            return `export const ${name} = ${JSON.stringify(value, null, 4)} as const;`;
        }).join('\n\n') + '\n\n' +
        types.join('\n\n') + '\n\n' +
        "export type ChecklistStepStatus = ChecklistStep['status'];\n" +
        "export type ChatFolderColor = typeof CHAT_FOLDER_COLORS[number];\n" +
        "export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };\n" +
        "export interface ChecklistTurn { role: string; timeline?: ReadonlyArray<{ toolCall?: ChecklistToolCall } | null | undefined>; toolCalls?: readonly ChecklistToolCall[]; }\n";
}
export function writeRuntimeConstants(root, binaryName) {
    const addon = createRequire(import.meta.url)(path.join(root, binaryName));
    const generated = renderRuntimeConstants(JSON.parse(addon.runtimeHelperConstants()), fs.readFileSync(path.join(root, 'src/native-bindings.ts'), 'utf8'));
    fs.writeFileSync(path.join(root, 'src/generated-runtime-constants.ts'), generated);
    fs.writeFileSync(path.resolve(root, '../coc-shared/src/coc/generated-runtime-types.ts'), generated);
}
