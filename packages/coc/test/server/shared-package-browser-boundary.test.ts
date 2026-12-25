/**
 * Regression coverage for the de-vendored shared utilities.
 *
 * `coc-shared/path-utils` and `coc-shared` (e.g. `coc-shared/git/origin-id`) are imported by React
 * components, but their implementations now live behind package boundaries —
 * browser-safe path and shared helpers in coc-shared. A
 * re-export that reaches the Node-only `coc-core/platform` barrel, or an
 * origin resolver that reaches back into `crypto`, would only break at bundle
 * time; the server TypeScript build compiles neither of these entry points.
 *
 * So bundle the *built* package entry points for `platform: 'browser'` and
 * assert the transitive input set stays free of Node builtins, provider SDK
 * implementations and native-addon loading.
 */

import { describe, it, expect } from 'vitest';
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

const BROWSER_SAFE_ENTRY_POINTS = [
    '@plusplusoneplusplus/coc-shared/path-utils',
    '@plusplusoneplusplus/coc-shared',
    '@plusplusoneplusplus/coc-shared/coc',
    '@plusplusoneplusplus/coc-shared/git/origin-id',
    '@plusplusoneplusplus/coc-shared/git/normalize-url',
];

const NODE_BUILTINS = [
    'path', 'fs', 'os', 'child_process', 'crypto', 'http', 'https', 'net', 'tls', 'util', 'stream',
];

function bundleForBrowser(entryPoint: string): esbuild.BuildResult<{ metafile: true }> {
    return esbuild.buildSync({
        stdin: {
            contents: `export * from ${JSON.stringify(entryPoint)};`,
            resolveDir: process.cwd(),
            loader: 'js',
        },
        bundle: true,
        write: false,
        platform: 'browser',
        format: 'esm',
        metafile: true,
    });
}

describe.each(BROWSER_SAFE_ENTRY_POINTS)('%s browser boundary', entryPoint => {
    it('bundles for the browser without unresolved Node builtins', () => {
        expect(() => bundleForBrowser(entryPoint)).not.toThrow();
    });

    it('pulls in no Node builtins, provider SDKs or native addons', () => {
        const inputs = Object.keys(bundleForBrowser(entryPoint).metafile.inputs);

        for (const input of inputs) {
            for (const builtin of NODE_BUILTINS) {
                expect(input).not.toBe(builtin);
                expect(input).not.toBe(`node:${builtin}`);
            }
            expect(input).not.toMatch(/coc-native/);
            expect(input).not.toMatch(/\.node$/);
            expect(input).not.toMatch(/coc[/\\]src[/\\]agents[/\\]/);
            expect(input).not.toMatch(/coc-core[/\\]dist[/\\]platform[/\\]workspace-execution/);
            expect(input).not.toMatch(/coc-core[/\\]dist[/\\]platform[/\\]exec-utils/);
            expect(input).not.toMatch(/coc-core[/\\]dist[/\\]platform[/\\]path-security/);
            expect(input).not.toMatch(/coc-core[/\\]dist[/\\]platform[/\\]index/);
            expect(input).not.toMatch(/forge[/\\]dist[/\\]index\.js$/);
        }

        expect(inputs.length).toBeGreaterThan(0);
    });
});

describe('coc-core/platform', () => {
    it('is Node-only, which is why the browser-safe re-exports must bypass it', () => {
        // Sanity check in the other direction: if this ever bundles cleanly for
        // the browser, the assertions above have stopped proving anything.
        expect(() => bundleForBrowser('@plusplusoneplusplus/coc-core/platform'))
            .toThrow(/child_process|"path"/);
    });

});

describe('server shared-runtime boundary', () => {
    it('emits no coc-shared runtime imports, reexports or dynamic loads', () => {
        const packagesRoot = path.resolve(__dirname, '../../..');
        function files(dir: string): string[] {
            return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
                entry.isDirectory() ? files(path.join(dir, entry.name))
                    : entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')
                        ? [path.join(dir, entry.name)] : []);
        }
        const runtimeLoads: string[] = [];
        for (const pkg of ['coc', 'forge', 'coc-core', 'coc-api', 'coc-native']) {
            for (const file of files(path.join(packagesRoot, pkg, 'src'))) {
                const text = fs.readFileSync(file, 'utf8');
                // Transpiling only drops code, so a file that never names the
                // package can't load it. Transpiling all ~1,200 files (11 MB)
                // took 7.5 s alone and over 60 s in a busy CI shard.
                if (!text.includes('@plusplusoneplusplus/coc-shared')) continue;
                const emitted = ts.transpileModule(text, {
                    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
                }).outputText;
                const source = ts.createSourceFile(file, emitted, ts.ScriptTarget.Latest, true);
                function visit(node: ts.Node): void {
                    if (ts.isCallExpression(node)
                        && (node.expression.kind === ts.SyntaxKind.ImportKeyword
                            || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
                        const target = node.arguments[0];
                        if (target && ts.isStringLiteralLike(target)
                            && /^@plusplusoneplusplus\/coc-shared(?:\/|$)/.test(target.text)) {
                            runtimeLoads.push(`${path.relative(packagesRoot, file)}: ${target.text}`);
                        }
                    }
                    ts.forEachChild(node, visit);
                }
                visit(source);
            }
        }
        expect(runtimeLoads).toEqual([]);
    });
});
