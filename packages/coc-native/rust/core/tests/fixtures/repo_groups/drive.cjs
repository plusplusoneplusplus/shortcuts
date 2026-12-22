// Runs one golden op against the repo-group API: the pre-port TypeScript
// when recording (generate-golden.cjs) and the coc-native wrapper when
// replaying (test/repo-groups-boundary.test.ts). The Rust test hands the same
// ops to `repo_groups::ops::run`.
'use strict';

/** The slice of coc's process store the API uses, over a plain list. */
function createStore(workspaces) {
    const list = workspaces.map(ws => ({ ...ws }));
    return {
        list,
        getWorkspaces: async () => list,
        registerWorkspace: async ws => { list.push(ws); },
        updateWorkspace: async (id, patch) => Object.assign(list.find(ws => ws.id === id) ?? {}, patch),
        removeWorkspace: async () => false,
        getProcess: async () => undefined,
    };
}

function drive(api, dataDir, store, op) {
    const { groupId } = op;
    const options = op.exclusiveWriter ? { exclusiveWriter: true } : undefined;
    switch (op.op) {
        case 'read': return api.readRepoGroup(dataDir, groupId, { strictMembers: op.strict });
        case 'write': return api.mutateRepoGroup(dataDir, groupId, () => op.file).then(() => undefined);
        case 'create': return api.createRepoGroup(dataDir, store, op.input, options);
        case 'update': return api.updateRepoGroup(dataDir, store, groupId, op.updates, options);
        case 'resolveMembers': return api.resolveRepoGroupMembers(dataDir, store, groupId, { strict: op.strict });
        case 'access': return api.getRepoGroupAccess(dataDir, store, true, groupId);
        case 'policy': return api.buildRepoGroupAccessPolicy(op.members);
        case 'claimOrchestrator': return api.claimRepoGroupOrchestrator(dataDir, store, groupId, op.processId);
        case 'pinnedFiles': return api.updateRepoGroupPinnedFiles(dataDir, groupId, op.change);
        case 'threads': return api.updateRepoGroupThreads(dataDir, groupId, op.input);
        case 'threadPins': return api.updateRepoGroupThreadPins(dataDir, groupId, op.pins);
        case 'clearDueReminders': return api.clearDueThreadReminders(dataDir, groupId);
        case 'setPaused': return api.setRepoGroupPaused(dataDir, groupId, op.input);
        case 'readOrder': return api.readSavedProjectOrder(dataDir);
        case 'writeOrder': return api.writeSavedProjectOrder(dataDir, op.ids);
        default: throw new Error(`unknown op ${op.op}`);
    }
}

module.exports = { createStore, drive };
