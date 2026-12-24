/**
 * Writes the functions that run inside a page of the server's browser, from `src/browser-control`, as
 * JavaScript that coc-server includes. Run it after changing one of them; a test checks that it was run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const packages = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SCRIPTS_DIR = path.join(packages, 'coc-native/rust/server/src/server_browser/scripts');
const FUNCTIONS = {
    browserDom: 'browser-control-dom.ts',
    browserClipRect: 'browser-control-clip.ts',
    frameOwnerGeometry: 'browser-control-page.ts',
    browserAnnotation: 'browser-annotation-dom.ts',
    browserAnnotationSnapshot: 'browser-annotation-snapshot.ts',
    browserPins: 'browser-control-pins.ts',
};

/** Each script by its file name. */
export function browserScripts() {
    return Object.fromEntries(Object.entries(FUNCTIONS).map(([name, file]) => {
        const text = fs.readFileSync(path.join(packages, 'coc/src/browser-control', file), 'utf8').replace(/\r\n/g, '\n');
        const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
        const found = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
        if (!found) {throw new Error(`${file} has no function ${name}`);}
        const { outputText } = ts.transpileModule(found.getText(source).replace(/^export /, ''), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true, newLine: ts.NewLineKind.LineFeed },
        });
        return [`${name}.js`, outputText];
    }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    fs.mkdirSync(SCRIPTS_DIR, { recursive: true });
    for (const [file, text] of Object.entries(browserScripts())) {fs.writeFileSync(path.join(SCRIPTS_DIR, file), text);}
}
