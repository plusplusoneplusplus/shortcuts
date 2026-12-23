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
        case 'parseContextUrl': return api.parseContextRepoUrl(op.url);
        case 'contextItems': return api.listProjectContext(dataDir, store, groupId, op.clones && { states: () => op.clones });
        case 'addContextRepos': return api.addProjectRepos(dataDir, store, groupId, op.inputs);
        case 'updateContextItem': return api.updateProjectContextItem(dataDir, groupId, op.itemId, op.input, store.list);
        case 'removeContextItem': return api.removeProjectContextItem(dataDir, groupId, op.itemId, store.list);
        case 'setContextPins':
            return op.pins
                ? api.setProjectContextPins(dataDir, store, groupId, op.itemId, op.pins)
                : api.setProjectContextPin(dataDir, store, groupId, op.itemId, op.path, op.pinned);
        case 'chatContext': return api.projectChatContext(dataDir, store, groupId);
        case 'memberChatContext': return api.memberRepoChatContext(dataDir, store, op.workspaceId);
        case 'sandboxChatContext': return api.sandboxChatContext(dataDir, op.sandbox);
        case 'resolveAccess': return api.resolveProjectAccess(dataDir, store, groupId, op.request);
        case 'isRegisteredAccess': return api.isRegisteredAccess(store, op.approval);
        case 'accessQuestion': return api.projectAccessQuestion(op.approval);
        case 'remoteRepoHandles': return api.extractRemoteRepoHandles(op.prompt);
        case 'remoteRepoRefs': return api.resolveRemoteRepoRefsBlock({ list: async () => ({ entries: op.entries }) }, op.prompt);
        case 'pack': return api.packProjectExtensions(op.project);
        case 'save': return api.saveSandboxProjectExtensions(dataDir, op.workspaceId, op.extensions);
        case 'readExtensions': return api.readSavedProjectExtensions(dataDir, op.workspaceId);
        case 'mergeProjectServers': return api.withProjectMcpServers(op.servers, op.project);
        default: throw new Error(`unknown op ${op.op}`);
    }
}

module.exports = { createStore, drive };
