import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const TYPES = [
    'AnchorMatchConfig', 'BaseAnchorData', 'AnchorRelocationResult', 'CommentSelection', 'MermaidContext',
    'MarkdownComment', 'DiffCommentSelection', 'DiffCommentContext', 'DiffCommentReply', 'DiffComment',
    'CommentsSettings', 'CommentsConfig', 'CodeBlock', 'ParsedTable', 'MarkdownHighlightResult',
];

export function renderSharedEditorTypes(bindings, defaults) {
    const source = ts.createSourceFile('native-bindings.ts', bindings, ts.ScriptTarget.Latest, true);
    const declarations = TYPES.map(name => {
        const declaration = source.statements.find(statement =>
            ts.isInterfaceDeclaration(statement) && statement.name.text === name);
        if (!declaration) throw new Error(`Rust bindings omitted shared editor type ${name}`);
        return declaration.getText(source);
    });
    const lineType = source.statements.find(statement =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === 'detectLineType')?.type;
    if (!lineType) throw new Error('Rust bindings omitted Markdown line type');
    return `/** Generated from coc-native's Rust bindings by build:native:core. Do not edit. */\n\n` +
        declarations.join('\n\n') + '\n\n' +
        `export type CommentAnchor = BaseAnchorData;\nexport type BaseMatchAnchor = BaseAnchorData;\n` +
        `export type AnchorRelocationStrategy = AnchorRelocationResult['reason'];\n` +
        `export type CommentStatus = MarkdownComment['status'];\n` +
        `export type CommentType = NonNullable<MarkdownComment['type']>;\n` +
        `export type MarkdownLineType = ${lineType.getText(source)};\n\n` +
        `export const DEFAULT_ANCHOR_MATCH_CONFIG: AnchorMatchConfig = ${JSON.stringify(defaults, null, 4)};\n`;
}

export function writeSharedEditorTypes(packageRoot) {
    const triple = process.platform === 'linux' ? `linux-${process.arch}-gnu`
        : process.platform === 'win32' ? `win32-${process.arch}-msvc` : `${process.platform}-${process.arch}`;
    const addon = createRequire(import.meta.url)(path.join(packageRoot, `coc-native.${triple}.node`));
    const bindings = fs.readFileSync(path.join(packageRoot, 'src/native-bindings.ts'), 'utf8');
    const generated = renderSharedEditorTypes(bindings, addon.defaultAnchorMatchConfig());
    for (const destination of [
        path.join(packageRoot, 'src/generated-editor-types.ts'),
        path.resolve(packageRoot, '../coc-shared/src/editor/generated-types.ts'),
    ]) fs.writeFileSync(destination, generated);
}
