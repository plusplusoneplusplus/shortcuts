// File utilities
export {
    FileOperationResult,
    ReadFileOptions,
    WriteFileOptions,
    YAMLOptions,
    safeExists,
    safeIsDirectory,
    safeIsFile,
    safeReadFile,
    safeWriteFile,
    ensureDirectoryExists,
    safeReadDir,
    safeStats,
    readYAML,
    writeYAML,
    safeCopyFile,
    safeRename,
    safeRemove,
    getFileErrorMessage,
    safeExistsAsync,
    safeStatsAsync,
    safeReadDirAsync,
    safeReadFileAsync,
} from './file-utils';

// Glob utilities
export {
    glob,
    getFilesWithExtension
} from './glob-utils';

// HTTP utilities
export {
    HttpResponse,
    httpGet,
    httpDownload,
    httpGetJson
} from './http-utils';

// Text matching utilities
export {
    AnchorMatchConfig,
    DEFAULT_ANCHOR_MATCH_CONFIG,
    BaseMatchAnchor,
    hashText,
    levenshteinDistance,
    calculateSimilarity,
    normalizeText,
    splitIntoLines,
    getCharOffset,
    offsetToLineColumn,
    findAllOccurrences,
    scoreMatch,
    findFuzzyMatch,
    extractContext
} from './text-matching';

// AI response parser
export {
    extractJSON,
    parseAIResponse
} from './ai-response-parser';

// Process monitor
export {
    Disposable,
    ProcessCheckResult,
    ProcessMonitorOptions,
    ProcessMonitor,
    getProcessMonitor,
    resetProcessMonitor,
} from './process-monitor';

// Paste context manager
export {
    PASTE_THRESHOLD,
    sniffContentExtension,
    separateQuestionFromPaste,
    savePasteContent,
    buildPasteFileReference,
    rewriteLargePrompt,
    cleanupStalePasteFiles,
    cleanupAllStalePasteFiles,
} from './paste-context-manager';
export type { SeparatedContent, SavePasteResult } from './paste-context-manager';

// Version comparison
export { compareVersions } from './version-compare';

// Message preview cleaner
export { computeMessagePreview } from './message-preview';
