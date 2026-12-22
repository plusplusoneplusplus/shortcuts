#!/usr/bin/env node
// Records what coc's pre-port storage snapshot code (server/storage/
// export-import-types, snapshot/snapshot-fs, snapshot/queue-domain,
// snapshot/image-blob-domain and the wipe deletions of the file domains)
// answered for the scenarios in scenarios.cjs, as golden.json. Each scenario
// builds a tree in a fresh temp dir, runs its steps, and records every result
// and the tree left behind. Paths read `<root>/...` with `/` separators and
// `savedAt` stamps read `<savedAt>`. Run with the pre-port coc build:
//   node generate-golden.cjs <path to packages/coc/dist>
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scenarios, normalize, readTree, writeTree } = require('./scenarios.cjs');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <coc dist dir>');
const storage = path.resolve(dist, 'server/storage');
const { validateExportPayload } = require(path.join(storage, 'export-import-types.js'));
const snapshotFs = require(path.join(storage, 'snapshot/snapshot-fs.js'));
const { createQueueDomain } = require(path.join(storage, 'snapshot/queue-domain.js'));
const { createImageBlobDomain } = require(path.join(storage, 'snapshot/image-blob-domain.js'));
const { createGitOpsDomain } = require(path.join(storage, 'snapshot/git-ops-domain.js'));
const { createPreferencesDomain } = require(path.join(storage, 'snapshot/preferences-domain.js'));
const { createBrowserScreenshotsDomain } = require(path.join(storage, 'snapshot/browser-screenshots-domain.js'));
const { createTeamsChannelBindingsDomain } = require(path.join(storage, 'snapshot/delegated-jobs-domain.js'));
const { buildStorageWipePlan } = require(path.join(storage, 'snapshot/registry.js'));

// The SQLite side of the queue domain is not part of this golden.
const fakeDb = { prepare() { return { run() {}, get() { throw new Error('no db'); }, all() { return []; } }; } };
const fakeStore = {
    getDatabase: () => fakeDb,
    getStorageStats: async () => ({ totalProcesses: 0 }),
    getWorkspaces: async () => [],
};

const restoreResult = () => ({
    importedProcesses: 0, importedWorkspaces: 0, importedQueueFiles: 0, importedBlobFiles: 0,
    importedScheduleFiles: 0, importedRepoPreferenceFiles: 0, errors: [],
});

async function run(step, abs) {
    const ctx = { dataDir: abs(step.dataDir ?? '<root>'), store: fakeStore };
    switch (step.op) {
        case 'validate': return validateExportPayload(step.payload);
        case 'isDirectory': return snapshotFs.isDirectory(abs(step.path));
        case 'listRepoDirs': return snapshotFs.listRepoDirs(ctx.dataDir);
        case 'listRepoFiles': return snapshotFs.listRepoFiles(ctx.dataDir, step.filename);
        case 'listBlobFiles': return snapshotFs.listBlobFiles(ctx.dataDir);
        case 'readRepoRootPath': return snapshotFs.readRepoRootPathFromQueueFile(abs(step.path));
        case 'preservedFiles': return (await buildStorageWipePlan(ctx)).preservedFiles;
        case 'collectQueues': {
            const r = await createQueueDomain().collect(ctx);
            return { items: r.data.queueHistory, count: r.metadata.queueFileCount, warnings: r.warnings };
        }
        case 'collectBlobs': {
            const r = await createImageBlobDomain().collect(ctx);
            return { items: r.data.imageBlobs, count: r.metadata.blobFileCount, warnings: r.warnings };
        }
        case 'writeQueues':
        case 'writeBlobs': {
            const domain = step.op === 'writeQueues' ? createQueueDomain() : createImageBlobDomain();
            const payload = step.op === 'writeQueues' ? { queueHistory: step.items } : { imageBlobs: step.items };
            const result = restoreResult();
            await (step.mode === 'merge' ? domain.restoreMerge : domain.restoreReplace)(payload, ctx, result);
            return {
                written: step.op === 'writeQueues' ? result.importedQueueFiles : result.importedBlobFiles,
                errors: result.errors,
            };
        }
        case 'delete': {
            const result = { errors: [] };
            const files = step.paths.map(abs);
            const plans = {
                queue: () => createQueueDomain().executeWipe(ctx, { queueFiles: files }, result),
                blob: () => createImageBlobDomain().executeWipe(ctx, { blobFiles: files }, result),
                gitOps: () => createGitOpsDomain().executeWipe(ctx, { gitOpsFiles: files }, result),
                repoPreferences: () => createPreferencesDomain().executeWipe(ctx, { repoPreferenceFiles: files }, result),
                globalPreferences: () => createPreferencesDomain().executeWipe(ctx, { repoPreferenceFiles: [], globalPreferenceFile: files[0] }, result),
                teams: () => createTeamsChannelBindingsDomain().executeWipe(ctx, files, result),
                directories: () => createBrowserScreenshotsDomain().executeWipe(ctx, files, result),
            };
            await plans[step.kind]();
            return result.errors;
        }
        default: throw new Error(`unknown op ${step.op}`);
    }
}

async function main() {
    const golden = [];
    for (const scenario of scenarios) {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-storage-golden-')));
        try {
            writeTree(root, scenario.tree ?? {});
            const abs = (p) => p.replace(/^<root>/, root);
            const results = [];
            for (const step of scenario.steps) {
                let outcome;
                try {
                    outcome = { result: await run(step, abs) };
                } catch (error) {
                    outcome = { thrown: { name: error.name, message: error.message } };
                }
                results.push(normalize(outcome, root));
            }
            golden.push({ ...scenario, results, after: normalize(readTree(root), root) });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 1) + '\n');
}

main().catch((error) => { console.error(error); process.exit(1); });
