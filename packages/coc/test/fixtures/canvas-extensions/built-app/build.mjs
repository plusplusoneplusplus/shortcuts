// Builds the "built-app" sample the way real npm-built extensions ship: TypeScript compiled and
// bundled by esbuild, an entry in any format the Copilot CLI loads, a code-split web app with a
// module Worker, a WASM file and CSS, and a runtime dependency left in node_modules.
// Usage: node build.mjs <outDir> [mjs|cjs|js]
import { build } from 'esbuild';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
const ADD_WASM = Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
    0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

/** @param {string} outDir @param {'mjs' | 'cjs' | 'js'} format */
export async function buildExtension(outDir, format = 'mjs') {
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.mkdir(outDir, { recursive: true });
    const esm = format !== 'cjs';
    await build({
        entryPoints: { extension: path.join(here, 'src', 'extension.ts') },
        outdir: outDir,
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: esm ? 'esm' : 'cjs',
        splitting: esm,
        chunkNames: 'chunks/[name]-[hash]',
        outExtension: { '.js': `.${format}` },
        // Resolved at runtime from the extension folder, like any npm dependency.
        external: ['@github/copilot-sdk', '@github/copilot-sdk/*', 'sample-esm-dep'],
        define: { __ENTRY_FORMAT__: JSON.stringify(format) },
        logLevel: 'error',
    });
    const web = path.join(outDir, 'web');
    await build({
        entryPoints: { main: path.join(here, 'web', 'main.ts'), worker: path.join(here, 'web', 'worker.ts') },
        outdir: web,
        bundle: true,
        platform: 'browser',
        format: 'esm',
        splitting: true,
        chunkNames: 'chunks/[name]-[hash]',
        assetNames: 'assets/[name]-[hash]',
        logLevel: 'error',
    });
    await fs.copyFile(path.join(here, 'web', 'index.html'), path.join(web, 'index.html'));
    await fs.writeFile(path.join(web, 'add.wasm'), ADD_WASM);
    // An ESM-only dependency: a CommonJS entry can reach it only through import().
    const dep = path.join(outDir, 'node_modules', 'sample-esm-dep');
    await fs.mkdir(dep, { recursive: true });
    await fs.writeFile(path.join(dep, 'package.json'), JSON.stringify({
        name: 'sample-esm-dep', version: '1.0.0', type: 'module', exports: { '.': './index.js' },
    }));
    await fs.writeFile(path.join(dep, 'index.js'), 'export const greeting = "hello from node_modules";\n');
    await fs.writeFile(path.join(outDir, 'package.json'), JSON.stringify({
        name: 'built-app', description: 'Bundled sample canvas extension', private: true,
        ...(format === 'js' ? { type: 'module' } : {}),
    }, null, 2));
    return path.join(outDir, `extension.${format}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [outDir, format] = process.argv.slice(2);
    if (!outDir) throw new Error('Usage: node build.mjs <outDir> [mjs|cjs|js]');
    console.log(await buildExtension(path.resolve(outDir), /** @type {any} */ (format ?? 'mjs')));
}
