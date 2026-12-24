/**
 * Defines the versioned JSON payload structure for CoC admin export/import,
 * including validation helpers.
 */

import type { AIProcess, WorkspaceInfo, QueuedTask, ProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';

// Temporary forward-declarations for types still in coc package.
// These will be replaced with proper imports once dependencies are extracted.

/** User UI preferences persisted on disk. */
export interface UserPreferences {
    /** Last-selected AI model in the SPA (empty string = default). */
    lastModel?: string;
    /** Last-selected generation depth in the SPA. */
    lastDepth?: 'deep' | 'normal';
}

/** CLI configuration from ~/.coc.yaml. */
export interface CLIConfig {
    model?: string;
    parallel?: number;
    output?: 'table' | 'json' | 'csv' | 'markdown';
    approvePermissions?: boolean;
    mcpConfig?: string;
    timeout?: number;
    persist?: boolean;
    showReportIntent?: boolean;
    toolCompactness?: 0 | 1 | 2 | 3;
    taskCardDensity?: 'compact' | 'dense';
    groupSingleLineMessages?: boolean;
    chat?: {
        followUpSuggestions?: {
            enabled?: boolean;
            count?: number;
        };
        askUser?: {
            enabled?: boolean;
        };
    };
    serve?: {
        port?: number;
        host?: string;
        dataDir?: string;
        theme?: 'auto' | 'light' | 'dark';
        serverName?: string;
    };
    terminal?: {
        enabled?: boolean;
    };
    notes?: {
        enabled?: boolean;
    };
    myWork?: {
        enabled?: boolean;
    };
    ralph?: {
        enabled?: boolean;
    };
    vimNavigation?: {
        enabled?: boolean;
    };
    cron?: {
        enabled?: boolean;
    };
    features?: {
        commitChatLens?: boolean;
    };
    store?: {
        backend?: 'file' | 'sqlite';
    };
}

/** Data wiper instance for clearing server data (opaque handle). */
export interface DataWiper {
    getDryRunSummary(): Promise<any>;
    wipeData(): Promise<any>;
}

/** Queue persistence for saving/restoring task queues (opaque handle). */
export interface QueuePersistence {
    restore(): void;
    /** Resolves once every queue change up to now is in the database. */
    stored?(): Promise<void>;
}

// ============================================================================
// Types
// ============================================================================

/** Metadata summary embedded in every export payload. */
export interface ExportMetadata {
    processCount: number;
    workspaceCount: number;
    queueFileCount: number;
    /** Number of image blob files included in the export. Optional for backward compat. */
    blobFileCount?: number;
    /** Number of per-repo preference snapshots included. */
    repoPreferenceCount?: number;
    /** Number of schedule snapshots included. */
    scheduleFileCount?: number;
    /** Non-fatal export warnings, such as skipped corrupt files. */
    warnings?: string[];
}

/** One task's externalized images, included in the export payload. */
export interface ImageBlobEntry {
    taskId: string;
    images: unknown[];
}

/** Original bytes of one file in a conversation turn. */
export interface AttachmentFileEntry {
    processId: string;
    turnIndex: number;
    fileIndex: number;
    data: string;
}

/** Per-repo queue snapshot included in an export. */
export interface QueueSnapshot {
    repoRootPath: string;
    repoId: string;
    pending: QueuedTask[];
    history: QueuedTask[];
    isPaused?: boolean;
}

/** Per-repo preferences snapshot included in an export. */
export interface RepoPreferencesSnapshot {
    repoId: string;
    repoRootPath: string;
    preferences: Record<string, unknown>;
}

/** Per-repo schedule snapshot included in an export. */
export interface ScheduleSnapshot {
    repoId: string;
    repoRootPath: string;
    schedules: unknown[];
    scheduleRuns: unknown[];
}

/** Top-level export/import payload. */
export interface CoCExportPayload {
    version: number;
    /** ISO 8601 timestamp of when the export was created. */
    exportedAt: string;
    /** Server version from package.json (informational). */
    serverVersion?: string;
    metadata: ExportMetadata;
    processes: AIProcess[];
    workspaces: WorkspaceInfo[];
    queueHistory: QueueSnapshot[];
    /** Preferences blob: `{ global?: GlobalPreferences; repos?: Record<string, PerRepoPreferences> }`. */
    preferences: Record<string, unknown>;
    /** Optional snapshot of the server configuration at export time. */
    serverConfig?: CLIConfig;
    /** Externalized image blobs per task. Optional for backward compat with pre-feature exports. */
    imageBlobs?: ImageBlobEntry[];
    /** Original file bytes. Optional for exports made before file attachments were stored. */
    attachmentFiles?: AttachmentFileEntry[];
    /** Per-repo preferences snapshots. Optional for backward compat. */
    repoPreferences?: RepoPreferencesSnapshot[];
    /** Per-repo schedule snapshots. Optional for backward compat. */
    scheduleHistory?: ScheduleSnapshot[];
}

/** Options passed to the data exporter. */
export interface ExportOptions {
    /** ProcessStore instance to read processes and workspaces from. */
    store: ProcessStore;
    /** CoC data directory (e.g. ~/.coc). */
    dataDir: string;
    /** Server version string (informational, included in payload). */
    serverVersion?: string;
    /** Optional function to load the CLI config file (injected from CLI layer). */
    loadConfigFile?: (configPath?: string) => CLIConfig | undefined;
}

/** Import strategy: replace all data or merge with existing. */
export type ImportMode = 'replace' | 'merge';

/** Options passed to the data importer. */
export interface ImportOptions {
    /** ProcessStore instance to write processes and workspaces to. */
    store: ProcessStore;
    /** CoC data directory (e.g. ~/.coc). */
    dataDir: string;
    /** Import strategy. */
    mode: ImportMode;
    /** DataWiper instance used to clear data in replace mode. */
    wiper: DataWiper;
    /** Optional: factory returning the TaskQueueManager (for queue reset in replace mode). */
    getQueueManager?: () => TaskQueueManager | undefined;
    /** Optional: factory returning the QueuePersistence (for queue restore after import). */
    getQueuePersistence?: () => QueuePersistence | undefined;
}

/** Result summary returned after an import operation. */
export interface ImportResult {
    /** Unsupported runtime canvas records filtered from raw snapshot payloads. */
    droppedCanvasRecords?: number;
    importedProcesses: number;
    importedWorkspaces: number;
    importedQueueFiles: number;
    importedBlobFiles: number;
    importedScheduleFiles: number;
    importedRepoPreferenceFiles: number;
    errors: string[];
}

// ============================================================================
// Validation
// ============================================================================

/**
 * `EXPORT_SCHEMA_VERSION` and `validateExportPayload` (version, required
 * top-level fields, arrays are arrays and objects objects; unknown extra
 * fields allowed) live in coc-native's storage snapshot capability.
 */
export { EXPORT_SCHEMA_VERSION, validateExportPayload } from '@plusplusoneplusplus/coc-native';
export type { ExportPayloadValidation as ValidationResult } from '@plusplusoneplusplus/coc-native';
