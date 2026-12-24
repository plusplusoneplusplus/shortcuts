/**
 * N-API boundary tests for forge tasks.
 *
 * `rust/core/tests/forge_tasks_fs.rs` pins the Rust scan and feature reads
 * against the TypeScript they replaced. This replays the same golden through
 * the wrapper: the tree's key order, `Date`s, absent keys and context
 * documents without a status, the feature-read errors, and every prompt
 * wrapper. Statuses need a YAML parser, so here a stub reads `status: x`
 * lines and only the frontmatter hand-off is checked; coc's
 * `test/server/tasks-scan-parity.test.ts` replays the real statuses.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    applyDeepModePrefix,
    AUTO_FOLDER_SENTINEL,
    buildAutoFolderLocationBlock,
    buildCreateFromFeaturePrompt,
    buildCreateTaskPrompt,
    buildCreateTaskPromptWithName,
    buildDeepModePrompt,
    buildPlanGenerationSystemPrompt,
    readFeatureFolder,
    type TaskStatus,
    type TaskStatusParser,
} from '../src/forge-tasks';
import { TaskFiles } from '../src/task-files';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'forge_tasks', 'golden.json'), 'utf8'),
);

const temps: string[] = [];
afterEach(() => {
    for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function materialize(root: string, entries: any[]): void {
    for (const entry of entries) {
        const full = path.join(root, entry.path);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (entry.type === 'dir') fs.mkdirSync(full, { recursive: true });
        else if (entry.type === 'symlink') fs.symlinkSync(entry.target, full);
        else fs.writeFileSync(full, entry.hex !== undefined ? Buffer.from(entry.hex, 'hex') : entry.content);
    }
    for (const entry of entries) {
        if (entry.type !== 'file') continue;
        // Half a microsecond up: Node cuts the time to whole microseconds.
        const seconds = entry.mtime[0] + entry.mtime[1] / 1e9 + 5e-7;
        fs.utimesSync(path.join(root, entry.path), seconds, seconds);
    }
}

/** Golden form: dates as ms, `undefined` dropped, root as `<ROOT>`, `/` paths. */
function normalize(value: any, root: string): any {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'string') {
        const replaced = value.split(root).join('<ROOT>');
        return process.platform === 'win32' ? replaced.replace(/\\/g, '/') : replaced;
    }
    if (Array.isArray(value)) return value.map(v => normalize(v, root));
    if (value && typeof value === 'object') {
        const out: any = {};
        for (const [k, v] of Object.entries(value)) if (v !== undefined && k !== 'taskRootPath') out[k] = normalize(v, root);
        return out;
    }
    return value;
}

/** Statuses dropped: they come from the caller's parser. */
function withoutStatus(value: any): any {
    if (Array.isArray(value)) return value.map(withoutStatus);
    if (value && typeof value === 'object') {
        const out: any = {};
        for (const [k, v] of Object.entries(value)) if (k !== 'status') out[k] = withoutStatus(v);
        return out;
    }
    return value;
}

/** Whether the temp volume tells `x` from `X` (macOS and Windows volumes usually don't). */
const caseSensitiveFs = (() => {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tasks-case-'));
    try {
        fs.writeFileSync(path.join(probe, 'x'), '');
        return !fs.existsSync(path.join(probe, 'X'));
    } finally {
        fs.rmSync(probe, { recursive: true, force: true });
    }
})();
const skip = (scenario: any) =>
    (process.platform === 'win32' && scenario.unixOnly) || (scenario.caseSensitiveFs && !caseSensitiveFs);
/** Only order-sensitive comparisons on hosts whose readdir order the golden recorded. */
const sameOrder = process.platform !== 'win32';

function newRoot(): string {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tasks-boundary-'));
    temps.push(base);
    return path.join(base, 'root');
}

/** A repo's own task folder, not made yet, and its tree. */
function newTaskRepo() {
    const dataDir = newRoot();
    const root = path.join(dataDir, 'repos', 'ws', 'tasks');
    const files = new TaskFiles({ dataDir, workspaceId: 'ws', rootPath: path.join(dataDir, 'repo'), trustedDirs: [] });
    return { root, tree: (parse: TaskStatusParser) => files.tree(parse) };
}

describe('task tree scan through the wrapper', () => {
    // A task root never ends in a separator; the Rust replay covers those scans.
    for (const scenario of golden.scan.filter((s: any) => !s.rootSuffix)) {
        it.skipIf(skip(scenario) || !sameOrder)(scenario.name, async () => {
            const { root, tree: scan } = newTaskRepo();
            if (!scenario.missingRoot) fs.mkdirSync(root, { recursive: true });
            materialize(root, scenario.entries);
            const seen: string[] = [];
            const parse = (frontmatter: string): TaskStatus | undefined => {
                seen.push(frontmatter);
                return undefined;
            };
            const tree = await scan(parse);
            // The archive folder is the last child, when there is one.
            const archive = tree.children.at(-1)?.relativePath === 'archive' ? tree.children.pop() : null;
            expect(JSON.stringify(normalize(tree, root))).toBe(JSON.stringify(withoutStatus(scenario.hierarchy)));
            // Context documents carry no status key; task documents carry one.
            const walk = (folder: any) => {
                for (const doc of folder.contextDocuments ?? []) expect('status' in doc).toBe(false);
                for (const doc of folder.singleDocuments) expect('status' in doc).toBe(true);
                folder.children.forEach(walk);
            };
            walk(tree);
            expect(tree.singleDocuments.every(d => d.modifiedTime instanceof Date)).toBe(true);
            if (scenario.archive) {
                expect(JSON.stringify(normalize(archive, root))).toBe(JSON.stringify(withoutStatus(scenario.archiveNode)));
            }
        });
    }

    it('hands each task frontmatter to the parser and keeps its answer', async () => {
        const { root, tree: scan } = newTaskRepo();
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, 'a.md'), '---\n status: done \n---\n');
        fs.writeFileSync(path.join(root, 'b.md'), 'no frontmatter');
        fs.writeFileSync(path.join(root, 'README.md'), '---\nstatus: done\n---\n');
        const seen: string[] = [];
        const tree = await scan(fm => {
            seen.push(fm);
            return 'future';
        });
        expect(seen).toEqual(['status: done']);
        expect(tree.singleDocuments.map(d => [d.fileName, d.status])).toEqual([['a.md', 'future'], ['b.md', undefined]]);
        expect(tree.contextDocuments?.map(d => d.fileName)).toEqual(['README.md']);
    });
});

describe('feature folder reads through the wrapper', () => {
    for (const scenario of golden.feature) {
        it.skipIf(skip(scenario))(scenario.name, async () => {
            const folder = newRoot();
            if (scenario.folderIsFile) fs.writeFileSync(folder, 'file');
            else if (!scenario.missingRoot) fs.mkdirSync(folder);
            materialize(folder, scenario.entries);
            const recorded = scenario.result;
            if (recorded.error && recorded.error.name !== 'TypeError') {
                await expect(readFeatureFolder(folder)).rejects.toMatchObject({
                    code: recorded.error.code, message: recorded.error.message,
                });
                return;
            }
            const files = await readFeatureFolder(folder);
            if (recorded.value) {
                expect(files.description).toBe(recorded.value.description);
                expect(files.relatedFiles).toEqual(recorded.value.relatedFiles);
                expect(files.planContent).toBe(recorded.value.planContent);
                expect(files.specContent).toBe(recorded.value.specContent);
            }
        });
    }
});

describe('prompt wrappers', () => {
    const call = (fn: string, args: any[]): string => {
        const none = (v: any) => (v === null ? undefined : v);
        switch (fn) {
            case 'buildCreateTaskPrompt': return buildCreateTaskPrompt(args[0], args[1]);
            case 'buildCreateTaskPromptWithName': return buildCreateTaskPromptWithName(none(args[0]), args[1], args[2], none(args[3]));
            case 'buildCreateFromFeaturePrompt': return buildCreateFromFeaturePrompt(args[0], args[1], none(args[2]), args[3]);
            case 'buildDeepModePrompt': return buildDeepModePrompt(args[0], args[1], none(args[2]), args[3]);
            case 'buildPlanGenerationSystemPrompt': return buildPlanGenerationSystemPrompt(args[0]);
            case 'buildAutoFolderLocationBlock': return buildAutoFolderLocationBlock(args[0], args[1]);
            case 'applyDeepModePrefix': return applyDeepModePrefix(args[0]);
            default: throw new Error(fn);
        }
    };

    it('answer as forge did', () => {
        for (const { fn, args, out } of golden.prompts) expect(call(fn, args), `${fn} ${JSON.stringify(args)}`).toBe(out);
        expect(AUTO_FOLDER_SENTINEL).toBe(golden.constants.AUTO_FOLDER_SENTINEL);
    });
});
