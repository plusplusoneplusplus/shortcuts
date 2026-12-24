// Runs one golden op against the workspaces API: the pre-port TypeScript when
// recording (`old` in generate-golden.cjs) and the coc-native wrapper when
// replaying (test/workspaces-boundary.test.ts). The Rust test hands the same
// ops to `core::workspaces`.
'use strict';

/** `api.files(root, op)` and `api.text(op)` cover what the two sides name differently. */
async function drive(api, root, op) {
    const notes = api.createMyWorkOps(root);
    switch (op.api) {
        case 'files': return api.files(`${root}/files`, op);
        case 'text': return api.text(op);
        case 'notes':
            switch (op.op) {
                case 'list': return notes.listTasks();
                case 'patch': return notes.patchTask(op.id, op.patch);
                case 'add': return notes.addTask({ text: op.text, person: op.person });
                case 'archive': return notes.archiveChecked();
                default: throw new Error(`unknown op ${op.op}`);
            }
        case 'seed': return api.seedMyWorkDefaultNotes(op.root);
        case 'browse': return api.browse(op.dir, op.showHidden);
        case 'read': return api.readFile(op.path);
        case 'discover': return api.discover(op.dir, op.registered);
        case 'hasGit': return api.hasGitDirectory(op.dir);
        case 'contentType': return api.projectFileContentType(op.file);
        default: throw new Error(`unknown api ${op.api}`);
    }
}

module.exports = { drive };
