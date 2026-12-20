import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const INTERFACES = ['AttachedFileBlock', 'ChatTitleSource', 'SseFrame', 'SseBuffer'];

export function renderSharedChatTypes(bindings, constants) {
    const source = ts.createSourceFile('native-bindings.ts', bindings, ts.ScriptTarget.Latest, true);
    const declarations = INTERFACES.map(name => {
        const declaration = source.statements.find(statement =>
            ts.isInterfaceDeclaration(statement) && statement.name.text === name);
        if (!declaration) throw new Error(`Rust bindings omitted shared chat type ${name}`);
        return declaration.getText(source);
    });
    const values = {
        PAGE_TURNS: constants.pageTurns,
        PROMPT_PREVIEW_MAX_LENGTH: constants.promptPreviewMaxLength,
        ASK_USER_RESUME_BLOCK_TAG: constants.askUserResumeBlockTag,
        RALPH_INSTRUCTIONS_BLOCK_TAG: constants.ralphInstructionsBlockTag,
        INJECTED_PROMPT_BLOCK_TAGS: constants.injectedPromptBlockTags,
    };
    if (!Number.isInteger(values.PAGE_TURNS) || values.PAGE_TURNS < 1
        || !Number.isInteger(values.PROMPT_PREVIEW_MAX_LENGTH) || values.PROMPT_PREVIEW_MAX_LENGTH < 3
        || typeof values.ASK_USER_RESUME_BLOCK_TAG !== 'string'
        || typeof values.RALPH_INSTRUCTIONS_BLOCK_TAG !== 'string'
        || !Array.isArray(values.INJECTED_PROMPT_BLOCK_TAGS)
        || values.INJECTED_PROMPT_BLOCK_TAGS.some(tag => typeof tag !== 'string')) {
        throw new Error('Rust bindings omitted shared chat constants');
    }
    return `/** Generated from coc-native's Rust bindings by build:native:core. Do not edit. */\n\n` +
        Object.entries(values).map(([name, value]) =>
            `export const ${name} = ${JSON.stringify(value)}${Array.isArray(value) ? ' as const' : ''};`)
            .join('\n\n') + '\n\n' + declarations.join('\n\n') + '\n';
}

export function writeSharedChatTypes(packageRoot, binaryName) {
    const bindings = fs.readFileSync(path.join(packageRoot, 'src/native-bindings.ts'), 'utf8');
    const addon = createRequire(import.meta.url)(path.join(packageRoot, binaryName));
    const generated = renderSharedChatTypes(bindings, addon.sharedChatConstants());
    for (const destination of [
        path.join(packageRoot, 'src/generated-chat-types.ts'),
        path.resolve(packageRoot, '../coc-shared/src/chat/generated-types.ts'),
    ]) {
        fs.writeFileSync(destination, generated);
    }
}
