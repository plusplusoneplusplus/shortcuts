/** Native Notes capability validation at the CoC composition boundary. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    NativeAddonLoadError,
    nativeAddonStatus,
    resetNativeAddonCache,
} from '@plusplusoneplusplus/coc-native';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { createExecutionServer } from '../../src/server/index';

const WORKSPACE_EXECUTION_EXPORTS = [
    'resolveWorkspaceExecutionContext', 'translatePathForExecution', 'translatePathForHostFilesystem',
    'resolvePathInExecutionContext', 'resolvePathForHostFilesystem', 'normalizeExecutionPath',
    'isWithinDirectory', 'buildWslCommandArgs', 'normalizeWslExecutionPath', 'getWslExecutablePath',
    'getDefaultWslDistro', 'clearWorkspaceExecutionCaches', 'getDefaultWslDistroAsync',
    'resolveWorkspaceExecutionContextAsync', 'translatePathForHostFilesystemAsync',
    'resolvePathForHostFilesystemAsync', 'normalizeExecutionPathAsync',
    'toForwardSlashes', 'isWindowsDrivePath', 'isLinuxAbsolutePath', 'isWslUncPath',
    'getWslUncRoot', 'parseWslUncPath', 'trimTrailingPathSeparators', 'windowsPathToWslPath',
    'toNativePath', 'toWslUncPath', 'mapSystemErrorCode', 'warmWslDistroCache',
    'isWslExecutionContext', 'isWslPath',
];

const TRIGGER_STORE_EXPORTS = [
    'NativeTriggerStoreHandle',
];

const REPOS_EXPORTS = [
    'NativePrReviewStateHandle', 'validateReviewProgressInput', 'validateRecentOpenedPullRequestInput',
    'emptyReviewProgressJson', 'repoInfoFromWorkspace', 'clearRepoGitInfoCache',
];

const TERMINAL_SESSION_EXPORTS = [
    'NativeTerminalRegistry',
    'terminalPersistenceDir',
    'terminalPersistenceMetaPath',
    'terminalPersistenceLogPath',
    'terminalPersistenceSave',
    'terminalPersistenceLoad',
    'terminalPersistenceRemove',
    'terminalRestartSeparator',
];

const CANVAS_STORE_EXPORTS = [
    'NativeCanvasStore', 'isValidCanvasId', 'normalizeCanvasLanguage', 'generateCanvasId', 'hasEncodedPathEscape',
    'isSafeCanvasFilePath', 'normaliseExcalidrawScene', 'parseKustoState', 'createEmptyKustoState',
    'readCanvasVersionMeta', 'writeCanvasFileAtomic',
];

const VOICE_EXPORTS = [
    'isCodeLikeTerm',
    'extractDictationTerms',
    'phoneticKey',
    'applyDictationFixes',
    'diffDictationFixes',
    'whisperPromptWithTerms',
    'buildDictationFixPrompt',
    'parseDictationEdits',
    'soundsAlike',
    'applyDictationEdits',
    'cleanWhisperOutput',
    'whisperLanguage',
    'whisperModelCatalog',
    'whisperModelPath',
    'trimVoicePrompt',
    'isWav',
    'parseFoundryEndpoint',
    'pickFoundryWhisperModel',
    'findWhisperBinary',
    'findWhisperServerBinary',
    'findManagedWhisperBinary',
    'whisperInstaller',
    'voiceContextTerms',
    'voiceTranscribePrompt',
    'voiceStatus',
    'voiceModels',
    'whisperDownloadProgress',
    'whisperDownloadError',
    'startWhisperModelDownload',
    'deleteWhisperModel',
    'startWhisperInstall',
    'whisperInstallState',
    'transcribeWithFoundry',
    'DictationFixStore',
    'WhisperServerPool',
];

const PREFERENCES_EXPORTS = [
    'validatePerRepoPreferencesJson',
    'validateGlobalPreferencesJson',
    'normalizeGlobalPreferencesForReadJson',
    'applyRepoPreferencesPatchJson',
    'applyGlobalPreferencesPatchJson',
    'readPreferencesFile',
    'readGlobalPreferencesFile',
    'writePreferencesFile',
    'readRepoPreferencesFile',
    'writeRepoPreferencesFile',
    'resolveRepoDefaultModel',
    'buildDocumentResolvePrompt',
    'buildDiffResolvePrompt',
];

const MCP_OAUTH_EXPORTS = [
    'readOsSecret', 'decodeKeychainValue', 'mcpServerStoreKey',
    'readCopilotMcpServerAuth', 'clearCopilotMcpServerAuth', 'runMcpOauthMaintenancePass',
    'aadTokenEndpoint', 'composeRefreshScope', 'sanitizeRequestScope',
    'McpOauthManager', 'ClaudeMcpOAuthStore', 'CodexMcpOAuthStore',
];

const DREAMS_EXPORTS = [
    'NativeDreamStoreHandle', 'dreamsPrefilterCandidate', 'dreamsBuildDedupFingerprint', 'dreamsBuildAnalysisPrompt',
    'dreamsBuildCriticPrompt', 'dreamsNormalizeAnalysisCandidates', 'dreamsParseCriticResponse',
    'dreamsApplyCriticResponse', 'dreamsPlanSelection', 'dreamsScreenEntry', 'dreamsBuildConversation',
    'dreamsCheckIdleReadiness', 'dreamsResolveLimits',
];

const PEER_CHANNEL_EXPORTS = ['NativePeerChannel'];

const RALPH_SESSION_STORE_EXPORTS = ['ralphSessionPaths', 'ralphSessionStoreRun'];

const REPO_GROUP_EXPORTS = [
    'repoGroupRun', 'repoGroupIsId', 'repoGroupIsEnvironmentId', 'repoGroupIsAppearanceKey', 'repoGroupIsSafeBranchName',
    'repoGroupUrlHasCredentials', 'repoGroupRedactUrlCredentials', 'repoGroupNormalizeFilePath', 'repoGroupParseModelChoice',
    'repoGroupParseSandboxSetup', 'repoGroupRootsOverlap',
];

const WORKSPACES_EXPORTS = [
    'projectFilesRun', 'projectFilesWrite', 'projectFileContentType', 'myWorkTextRun', 'myWorkNotesRun', 'workspaceEnsureRoot',
    'serverFolderResolve', 'serverFolderBrowse', 'serverFileRead', 'workspaceHasGitDirectory', 'workspaceDiscoverRepos',
];

const LANGUAGE_SERVER_SESSION_EXPORTS = [
    'NativeLanguageServerSessionLifecycle', 'NativeLanguageServerSessionRegistry', 'NativeLanguageServerRegistrations',
    'languageServerDefaultClientCapabilities', 'resolveLanguageServerConfigurationSection',
    'languageServerConfigurationResponse', 'resolveLanguageServerPrimeDocument', 'languageServerPrimeDefaults',
    'resolveLanguageServerFileIdentity', 'filterInstallableLanguageServers',
];

const NOTES_ROOTS_EXPORTS = [
    'resolveTaskRoot', 'resolveAllTaskRoots', 'taskRootPathComparisonKey', 'resolveExistingTaskRoots',
    'discoverTaskDerivedNotesRoots', 'canonicalizeExistingNotesDirectory', 'resolveNotesRoot',
    'validateNotesRootPath', 'encodeRootPath', 'maxAdditionalNotesRoots', 'listNotesRoots', 'addNotesRoot',
    'removeNotesRoot',
];

const ENV_KEYS = ['COC_NATIVE', 'COC_NATIVE_PATH'] as const;

describe('native Notes capability at server startup', () => {
    let savedEnv: Record<(typeof ENV_KEYS)[number], string | undefined>;
    let tempDir: string;
    let server: ExecutionServer | undefined;

    beforeEach(() => {
        savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]])) as typeof savedEnv;
        for (const key of ENV_KEYS) delete process.env[key];
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-notes-startup-'));
        resetNativeAddonCache();
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
        resetNativeAddonCache();
        fs.rmSync(tempDir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    /** Writes a stub addon; `source` can borrow capabilities from the built binary as `real`. */
    function useAddon(source: string, name = 'stub.js'): string {
        const addonPath = path.join(tempDir, name);
        const { binaryPath } = nativeAddonStatus();
        if (!binaryPath) throw new Error('The native addon must be built before running startup tests');
        fs.writeFileSync(addonPath,
            `const real = require(${JSON.stringify(binaryPath)});\n${source}\n` +
                'module.exports.NativeDatabaseHandle = real.NativeDatabaseHandle;\n' +
                'module.exports.NativeWatchService = real.NativeWatchService;\n' +
                'module.exports.NativeProcessStoreHandle = real.NativeProcessStoreHandle;\n' +
                'module.exports.initializeProcessDatabase = real.initializeProcessDatabase;\n' +
                'module.exports.processSchemaInfo = real.processSchemaInfo;\n' +
                'module.exports.NativeQueueStoreHandle = real.NativeQueueStoreHandle;\n' +
                'module.exports.NativeTaskGroupStoreHandle = real.NativeTaskGroupStoreHandle;\n' +
                'module.exports.planSyncMirror = real.planSyncMirror;\n' +
                'module.exports.planSyncUnionMerge = real.planSyncUnionMerge;\n' +
                'for (const k of ["syncReadReconcileMarker", "syncWriteReconcileMarker", "syncReadResolutionMarker", "syncWriteResolutionMarker", "syncIsUnrelatedHistoriesError", "syncShouldReconcile", "syncReconcileCommitMessage", "syncSummarizeMergePlan", "syncResolutionCommitMessage", "syncResolutionStrategyLabel", "syncBuildConflictBlob", "syncIsNotesTreeNonEmpty", "syncScanTree", "syncWriteMergePlan", "syncResolveConflictSimple", "syncConflictPrompt", "syncFinishAiResolution", "syncGitRun"]) module.exports[k] = real[k];\n' +
                'module.exports.validateCronExpression = real.validateCronExpression;\n' +
                'module.exports.nextCronTimeMs = real.nextCronTimeMs;\n' +
                'module.exports.describeCronExpression = real.describeCronExpression;\n' +
                'module.exports.parseMessagingCommand = real.parseMessagingCommand;\n' +
                'module.exports.messagingCommandSpecs = real.messagingCommandSpecs;\n' +
                'module.exports.messagingModeSpecs = real.messagingModeSpecs;\n' +
                'module.exports.messagingHelpSegments = real.messagingHelpSegments;\n' +
                'module.exports.ProviderServiceHandle = real.ProviderServiceHandle;\n' +
                'module.exports.ProviderCancel = real.ProviderCancel;\n' +
                'module.exports.WorkItemsHandle = real.WorkItemsHandle;\n' +
                'module.exports.providersCall = real.providersCall;\n' +
                'module.exports.providersCallSync = real.providersCallSync;\n' +
                'module.exports.providersConfigure = real.providersConfigure;\n' +
                'module.exports.providersCreateService = real.providersCreateService;\n' +
                'module.exports.providersTokenCall = real.providersTokenCall;\n' +
                'module.exports.providersTokenSync = real.providersTokenSync;\n' +
                'module.exports.messagingHelpCommandSegments = real.messagingHelpCommandSegments;\n' +
                'module.exports.formatWhatsAppOutbound = real.formatWhatsAppOutbound;\n' +
                'module.exports.formatWhatsAppQuestion = real.formatWhatsAppQuestion;\n' +
                'module.exports.chunkWhatsAppText = real.chunkWhatsAppText;\n' +
                'module.exports.stripWhatsAppGlobalPrefix = real.stripWhatsAppGlobalPrefix;\n' +
                'module.exports.NativeTaskQueueStateHandle = real.NativeTaskQueueStateHandle;\n' +
                'module.exports.sharedHelper = real.sharedHelper;\n' +
                'module.exports.sharedHelperData = real.sharedHelperData;\n' +
                'for (const k of ["forgeQueueBuildFollowPrompt", "forgeQueueIsValidPauseHours", "forgeQueueIsValidTaskDelay", "forgeQueueToProcessId", "forgeQueueToTaskId", "forgeQueueIsProcessId", "forgeQueueEnsureProcessId", "forgeQueueFailurePlan", "forgeQueueTaskTimeout", "forgeQueueMarkerPauseUntil", "forgeQueueRegistryTotals", "NativeQueueExecutorStateHandle", "NativeRepoQueueKeysHandle"]) module.exports[k] = real[k];\n' +
                'for (const k of ["NativeCronStoreHandle", "NativeWakeupStoreHandle", "NativeScheduleRunStoreHandle", "cronTickAction", "completeCronTick", "pauseCronEntry", "expireCronEntry", "cancelCronEntry", "resumeCronEntry", "wakeupDelayMs", "wakeupTimes", "parseRepoScheduleOnBlock", "repoScheduleOnBlockError", "toRepoScheduleOnBlock", "repoScheduleId", "repoScheduleFromFile", "loadRepoScheduleOverrides", "saveRepoScheduleOverrides", "setRepoScheduleOverride", "removeRepoScheduleOverride"]) module.exports[k] = real[k];\n' +
                'for (const k of ["forgeCompareVersions", "forgeExtractJson", "forgeParseAiResponse", "forgeTemplateSubstitute", "forgeTemplateVariables", "forgeTemplateHasVariables", "forgeMessagePreview", "forgeReplyPreview", "forgeFinalReplyText", "forgeLatestNoteText", "forgePasteThreshold", "forgeRewriteLargePrompt", "forgeRemovePasteFile", "forgeCleanupStalePasteFiles"]) module.exports[k] = real[k];\n' +
                `for (const name of ${JSON.stringify([...WORKSPACE_EXECUTION_EXPORTS, ...MCP_OAUTH_EXPORTS, ...TRIGGER_STORE_EXPORTS, ...TERMINAL_SESSION_EXPORTS, ...VOICE_EXPORTS, ...DREAMS_EXPORTS, ...PEER_CHANNEL_EXPORTS, ...RALPH_SESSION_STORE_EXPORTS, ...REPOS_EXPORTS, ...REPO_GROUP_EXPORTS, ...PREFERENCES_EXPORTS, ...CANVAS_STORE_EXPORTS, ...LANGUAGE_SERVER_SESSION_EXPORTS, ...WORKSPACES_EXPORTS, ...NOTES_ROOTS_EXPORTS])}) module.exports[name] = real[name];\n`);
        process.env.COC_NATIVE_PATH = addonPath;
        resetNativeAddonCache();
        return addonPath;
    }

    async function expectStartupFailure(...messageParts: string[]): Promise<void> {
        let failure: unknown;
        try {
            await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir: tempDir });
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(NativeAddonLoadError);
        for (const part of messageParts) expect((failure as Error).message).toContain(part);
    }

    it('fails composition when the native binary is missing', async () => {
        process.env.COC_NATIVE_PATH = path.join(tempDir, 'absent.node');

        await expectStartupFailure(
            'no native binary',
            'Build it with `npm run build:native -w packages/coc-native`',
        );
    });

    it('fails composition when the native binary is unloadable', async () => {
        const addonPath = useAddon('not a native binary', 'broken.node');

        await expectStartupFailure(
            `failed to load ${addonPath}`,
            'Caused by:',
            'npm run build:native -w packages/coc-native',
        );
    });

    it('fails composition when the binary predates Notes refresh support', async () => {
        useAddon(
            'class NotesIndex { async search() { return { results: [], truncated: false }; } } ' +
                'module.exports = { NotesIndex, buildNotesIndex: async () => new NotesIndex() };',
        );

        await expectStartupFailure(
            'does not export a Notes content index',
            'predates the Notes-index capability',
            'rebuild it with `npm run build:native -w packages/coc-native`',
        );
    });

    it('reports every loaded native capability after successful startup', async () => {
        const addonPath = useAddon(
            'class NotesIndex { async search() { return { results: [], truncated: false }; } ' +
                'async refresh() {} async refreshChanged() {} } ' +
                'module.exports = { RepoFiles: real.RepoFiles, openRepoFiles: real.openRepoFiles, NotesIndex, ' +
                'buildNotesIndex: async () => new NotesIndex() };',
        );
        const stderrWrites: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderrWrites.push(String(chunk));
            return true;
        });

        server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir: tempDir });

        expect(stderrWrites.join('')).toContain(`native file index: loaded (${addonPath})`);
        expect(stderrWrites.join('')).toContain(`native Notes index: loaded (${addonPath})`);
        expect(stderrWrites.join('')).toContain(`native content search: loaded (${addonPath})`);
    });

    it('reports file index and content search as unavailable when RepoFiles predates content search', async () => {
        // Not a startup failure: repo files are resolved on first use, so a
        // stale binary shows up here rather than blocking the whole server.
        // Content search lives on the RepoFiles handle, so both lines share one reason.
        const addonPath = useAddon(
            'class NotesIndex { async search() { return { results: [], truncated: false }; } ' +
                'async refresh() {} async refreshChanged() {} } ' +
                'class RepoFiles { readBlob() {} writeBlob() {} listDirectory() {} listFiles() {} ' +
                'replaceContent() {} indexFiles() {} searchFiles() {} searchFilesRanked() {} invalidate() {} dispose() {} } ' +
                'module.exports = { RepoFiles, openRepoFiles: () => new RepoFiles(), NotesIndex, ' +
                'buildNotesIndex: async () => new NotesIndex() };',
        );
        const stderrWrites: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderrWrites.push(String(chunk));
            return true;
        });

        server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir: tempDir });

        expect(stderrWrites.join('')).toContain(
            `native file index: unavailable (${addonPath} does not export repo files)`,
        );
        expect(stderrWrites.join('')).toContain(
            `native content search: unavailable (${addonPath} does not export repo files)`,
        );
    });
});
