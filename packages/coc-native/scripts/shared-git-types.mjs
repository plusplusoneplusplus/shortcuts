import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const TYPES = [
    'CanonicalOriginInput', 'CanonicalOriginIdentity', 'RepoIdentityInput', 'RepoIdentity',
    'PrIdentity', 'AutoMergeNotice', 'DetectedPullRequest', 'ToolCallLike', 'PullRequestDetectionOptions',
    'PullRequestSortable',
];

/** Copy declarations, never runtime imports, into the browser-safe package. */
export function renderSharedGitTypes(bindings) {
    const source = ts.createSourceFile('native-bindings.ts', bindings, ts.ScriptTarget.Latest, true);
    const declarations = TYPES.map(name => {
        const declaration = source.statements.find(statement =>
            ts.isInterfaceDeclaration(statement) && statement.name.text === name);
        if (!declaration) throw new Error(`Rust bindings omitted shared Git type ${name}`);
        return declaration.getText(source);
    });
    return `/** Generated from coc-native's Rust bindings by build:native:core. Do not edit. */\n\n` +
        declarations.join('\n\n') + `\n\nexport type CanonicalOriginProvider = CanonicalOriginIdentity['provider'];\n`;
}

export function writeSharedGitTypes(packageRoot) {
    const bindings = fs.readFileSync(path.join(packageRoot, 'src/native-bindings.ts'), 'utf8');
    const destination = path.resolve(packageRoot, '../coc-shared/src/git/generated-types.ts');
    fs.writeFileSync(destination, renderSharedGitTypes(bindings));
}
