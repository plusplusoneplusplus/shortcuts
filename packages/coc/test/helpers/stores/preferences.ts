/** The preferences files of a data folder, for suites that seed or read them beside coc-server. */
import {
    llmToolGroups, MAX_ADDITIONAL_NOTES_ROOTS, readRepoPreferences as read, writeRepoPreferences as write, type PerRepoPreferences, type PreferencesToolPolicy,
} from '@plusplusoneplusplus/coc-native';

export { readPreferences, writePreferences } from '@plusplusoneplusplus/coc-native';

const { removed, nonGateable, defaultApprovalRequired } = llmToolGroups();
const TOOLS: PreferencesToolPolicy = {
    removedLlmTools: [...removed], nonGateableLlmTools: nonGateable, defaultApprovalRequiredLlmTools: defaultApprovalRequired, maxAdditionalNotesRoots: MAX_ADDITIONAL_NOTES_ROOTS,
};

export function readRepoPreferences(dataDir: string, workspaceId: string): PerRepoPreferences {
    return read(dataDir, workspaceId, TOOLS);
}

export function writeRepoPreferences(dataDir: string, workspaceId: string, preferences: PerRepoPreferences): void {
    write(dataDir, workspaceId, preferences, TOOLS);
}
