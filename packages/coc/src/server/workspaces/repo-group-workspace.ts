/**
 * Repo groups (projects), run by coc-native (`packages/coc-native/src/repo-groups.ts`,
 * `rust/core/src/repo_groups`). This is the module coc imports them from; it
 * adds the one thing the library can't know, that a refused writer is an
 * `APIError`.
 */

import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import {
    createRepoGroup as createNative,
    RepoGroupConflictError,
    updateRepoGroup as updateNative,
    type RepoGroupCreateInput,
    type RepoGroupFile,
    type RepoGroupUpdate,
} from '@plusplusoneplusplus/coc-native';
import { APIError } from '../errors';

export {
    buildRepoGroupAccessPolicy,
    claimRepoGroupOrchestrator,
    clearDueThreadReminders,
    deleteRepoGroup,
    getRepoGroupAccess,
    isEnvironmentId,
    isProjectAppearanceKey,
    isRepoGroupWorkspaceId,
    isSafeBranchName,
    mutateRepoGroup,
    normalizeProjectFilePath,
    parseModelChoice,
    parseSandboxSetupEntry,
    PROJECT_FILES_DIR_NAME,
    PROJECT_INSTRUCTIONS_MAX_LENGTH,
    PROJECT_PINNED_FILES_MAX,
    projectAppearance,
    projectFilesRoot,
    projectSettings,
    readRepoGroup,
    redactUrlCredentials,
    REPO_GROUP_DESCRIPTION_MAX_LENGTH,
    REPO_GROUP_FILE_NAME,
    REPO_GROUP_ID_PREFIX,
    RepoGroupAccessPolicyError,
    repoGroupRootsOverlap,
    RepoGroupValidationError,
    repoUrlHasCredentials,
    resolveRepoGroupMembers,
    setRepoGroupPaused,
    updateRepoGroupPinnedFiles,
    updateRepoGroupThreadPins,
    updateRepoGroupThreads,
    withRepoGroupMutation,
} from '@plusplusoneplusplus/coc-native';
export type {
    ProjectNotificationSwitches,
    ProjectRemoteRepo,
    RepoGroupAccessPolicy,
    RepoGroupAppearanceUpdate,
    RepoGroupFile,
    RepoGroupMember,
    RepoGroupModelChoice,
    RepoGroupModels,
    RepoGroupRunOn,
    RepoGroupSandboxSetup,
    RepoGroupSettingsUpdate,
    RepoGroupThreadMark,
} from '@plusplusoneplusplus/coc-native';

/** Rethrows a refused writer as the 409 the API answers with. */
function asApiError(error: unknown): never {
    if (error instanceof RepoGroupConflictError) {
        throw new APIError(error.statusCode, error.message, error.code, error.details);
    }
    throw error;
}

/** See `createRepoGroup` in coc-native. */
export async function createRepoGroup(
    dataDir: string,
    store: ProcessStore,
    input: RepoGroupCreateInput,
    options: { exclusiveWriter?: boolean } = {},
): Promise<WorkspaceInfo> {
    return createNative(dataDir, store, input, options).catch(asApiError);
}

/** See `updateRepoGroup` in coc-native. */
export async function updateRepoGroup(
    dataDir: string,
    store: ProcessStore,
    groupId: string,
    updates: RepoGroupUpdate,
    options: { exclusiveWriter?: boolean } = {},
): Promise<RepoGroupFile | undefined> {
    return updateNative(dataDir, store, groupId, updates, options).catch(asApiError);
}
