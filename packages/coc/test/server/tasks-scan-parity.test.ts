/**
 * End-to-end parity of the task tree scan and the from-feature context reads
 * with forge's TypeScript they replaced.
 *
 * `coc-native`'s `rust/core/tests/fixtures/forge_tasks/golden.json` holds what
 * forge's `getFullTaskHierarchy`, coc's old `buildArchiveFolderNode` and
 * forge's `gatherFeatureContext` answered over temp-dir scenarios. This
 * rebuilds each scenario and compares the server's functions (Rust scan plus
 * js-yaml status and `related.yaml` reads here) byte for byte as JSON, key
 * order and statuses included. Recorded on Linux: on Windows the readdir
 * order differs (as Node's did), so the scan cases run on Unix only.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { gatherFeatureContext, scanArchiveFolder, scanTaskHierarchy } from '../../src/server/tasks/task-yaml';

// The fixture lives with the Rust tests in coc-native; locate that package
// through module resolution rather than a path into its source tree.
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const nativeRoot = path.resolve(path.dirname(nativeEntry), '..', '..');
const golden: any = JSON.parse(fs.readFileSync(
    path.join(nativeRoot, 'rust', 'core', 'tests', 'fixtures', 'forge_tasks', 'golden.json'),
    'utf8',
));

const temps: string[] = [];
afterEach(() => {
    for (const dir of temps.splice(0)) {fs.rmSync(dir, { recursive: true, force: true });}
});

function newRoot(): string {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-scan-parity-'));
    temps.push(base);
    return path.join(base, 'root');
}

function materialize(root: string, entries: any[]): void {
    for (const entry of entries) {
        const full = path.join(root, entry.path);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (entry.type === 'dir') {fs.mkdirSync(full, { recursive: true });}
        else if (entry.type === 'symlink') {fs.symlinkSync(entry.target, full);}
        else {fs.writeFileSync(full, entry.hex !== undefined ? Buffer.from(entry.hex, 'hex') : entry.content);}
    }
    for (const entry of entries) {
        if (entry.type !== 'file') {continue;}
        const seconds = entry.mtime[0] + entry.mtime[1] / 1e9;
        fs.utimesSync(path.join(root, entry.path), seconds, seconds);
    }
}

function normalize(value: any, root: string): any {
    if (value instanceof Date) {return value.getTime();}
    if (typeof value === 'string') {return value.split(root).join('<ROOT>');}
    if (Array.isArray(value)) {return value.map(v => normalize(v, root));}
    if (value && typeof value === 'object') {
        const out: any = {};
        for (const [k, v] of Object.entries(value)) {if (v !== undefined) {out[k] = normalize(v, root);}}
        return out;
    }
    return value;
}

describe.skipIf(process.platform === 'win32')('task tree scan parity', () => {
    for (const scenario of golden.scan) {
        it(scenario.name, async () => {
            const root = newRoot();
            if (!scenario.missingRoot) {fs.mkdirSync(root);}
            materialize(root, scenario.entries);
            const tree = await scanTaskHierarchy(root + (scenario.rootSuffix ?? ''));
            expect(JSON.stringify(normalize(tree, root))).toBe(JSON.stringify(scenario.hierarchy));
            if (scenario.archive && scenario.archiveNode !== null) {
                const node = await scanArchiveFolder(path.join(root, 'archive'));
                expect(JSON.stringify(normalize(node, root))).toBe(JSON.stringify(scenario.archiveNode));
            }
        });
    }
});

/** Whether the temp volume tells `x` from `X` (macOS and Windows volumes usually don't). */
const caseSensitiveFs = (() => {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-scan-case-'));
    try {
        fs.writeFileSync(path.join(probe, 'x'), '');
        return !fs.existsSync(path.join(probe, 'X'));
    } finally {
        fs.rmSync(probe, { recursive: true, force: true });
    }
})();

describe('feature context parity', () => {
    for (const scenario of golden.feature) {
        it.skipIf(scenario.caseSensitiveFs && !caseSensitiveFs)(scenario.name, async () => {
            const folder = newRoot();
            if (scenario.folderIsFile) {fs.writeFileSync(folder, 'file');}
            else if (!scenario.missingRoot) {fs.mkdirSync(folder);}
            materialize(folder, scenario.entries);
            let result: any;
            try {
                result = { value: await gatherFeatureContext(folder) };
            } catch (error: any) {
                result = { error: { name: error.name, code: error.code ?? null, message: error.message } };
            }
            expect(JSON.stringify(normalize(result, folder))).toBe(JSON.stringify(scenario.result));
        });
    }
});
