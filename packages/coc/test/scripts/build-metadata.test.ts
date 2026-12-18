import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const { writeBuildInfo } = await import('../../scripts/prebuild.mjs');
const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function packaged(tag?: string) {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-packaged-version-'));
    dirs.push(rootDir);
    const cocPackageRoot = path.join(rootDir, 'packages/coc');
    fs.mkdirSync(cocPackageRoot, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '3.5.2' }));
    fs.writeFileSync(path.join(cocPackageRoot, 'package.json'), JSON.stringify({ version: '1.2.0' }));
    writeBuildInfo({ rootDir, cocPackageRoot, env: { COC_RELEASE_TAG: tag, COC_BUILD_COMMIT: 'abc123def456' } });
    const dist = path.join(cocPackageRoot, 'dist/server/core');
    fs.mkdirSync(dist, { recursive: true });
    const compile = (source: string) => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    fs.writeFileSync(path.join(dist, 'build-info.js'), compile(fs.readFileSync(path.join(cocPackageRoot, 'src/server/core/build-info.ts'), 'utf8')));
    fs.writeFileSync(path.join(dist, 'build-metadata.js'), compile(fs.readFileSync(new URL('../../src/server/core/build-metadata.ts', import.meta.url), 'utf8')));
    return { rootDir, dist };
}

function read(dist: string, extra = '') {
    return execFileSync(process.execPath, ['-e', `
        const info = require('./build-metadata');
        ${extra}
        console.log(JSON.stringify({version: info.readCocVersion(), commit: info.readBuildCommit()}));
    `], { cwd: dist, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, COC_RELEASE_TAG: 'v99.99.99' } }).trim();
}

describe('packaged running build identity', () => {
    it.each(['v8.7.6', 'v8.7.6-beta.2'])('keeps %s after packaging removes the checkout', tag => {
        const { rootDir, dist } = packaged(tag);
        fs.rmSync(path.join(rootDir, 'package.json'));
        expect(JSON.parse(read(dist))).toEqual({ version: tag.slice(1), commit: 'abc123def456' });
        // A deployment may replace files while this process still runs the old code.
        expect(JSON.parse(read(dist, "require('fs').writeFileSync('build-info.js', 'exports.BUILD_VERSION = \"99.0.0\";');")))
            .toEqual({ version: tag.slice(1), commit: 'abc123def456' });
    });

    it('identifies checkout builds and source-only runs without borrowing a package version', () => {
        const { dist } = packaged();
        expect(JSON.parse(read(dist))).toEqual({ version: '3.5.2-dev', commit: 'abc123def456' });
        fs.rmSync(path.join(dist, 'build-info.js'));
        expect(JSON.parse(read(dist))).toEqual({ version: 'dev', commit: 'dev' });
    });

    it('does not hide errors inside generated metadata as a dev build', () => {
        const { dist } = packaged();
        fs.writeFileSync(path.join(dist, 'build-info.js'), "require('./missing-dependency');");
        expect(() => read(dist)).toThrow('missing-dependency');
    });
});
