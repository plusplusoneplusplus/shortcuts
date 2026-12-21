/**
 * Forge tasks: the task tree scan behind the Tasks panel, the feature folder
 * reads and the AI prompts for plan generation (was forge's `src/tasks`).
 *
 * YAML stays with the caller: the scan cuts each task's frontmatter and the
 * caller's `parseStatus` reads `status` from it; the feature read hands back
 * `related.yaml` as text.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { toForwardSlashes } from './generated-base';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeTasksBuildCreatePrompt', 'forgeTasksBuildCreatePromptWithName', 'forgeTasksBuildFromFeaturePrompt',
    'forgeTasksApplyDeepPrefix', 'forgeTasksBuildAutoFolderBlock', 'forgeTasksBuildSystemPrompt',
    'forgeTasksScanHierarchy', 'forgeTasksScanArchiveFolder', 'forgeTasksReadFeatureFolder',
] as const;

export type NativeForgeTasksAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeTasksAddon(addon: unknown): addon is NativeForgeTasksAddon {
    const candidate = addon as NativeForgeTasksAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeTasks(): NativeForgeTasksAddon {
    const addon = loadNativeAddon();
    if (isForgeTasksAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge tasks capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeTasksStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeTasksAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge tasks capability' };
}

// ============================================================================
// Task tree
// ============================================================================

/**
 * Task workflow status: `pending` (default), `in-progress`, `done`, or
 * `future` (captured, not ready to work on).
 */
export type TaskStatus = 'pending' | 'in-progress' | 'done' | 'future';

/** Reads `status` from a task's frontmatter text (YAML), or `undefined`. */
export type TaskStatusParser = (frontmatter: string) => TaskStatus | undefined;

/** One markdown file: `task1.plan.md` has `baseName` `task1`, `docType` `plan`. */
export interface TaskDocument {
    baseName: string;
    docType?: string;
    fileName: string;
    /** Absolute path, joined with the host's separator. */
    filePath: string;
    modifiedTime: Date;
    isArchived: boolean;
    /** Folder path from the tasks root with `/`; undefined at the root. */
    relativePath?: string;
    /** From the frontmatter; context documents have none. */
    status?: TaskStatus;
    /** Absolute filesystem path of the task root this document belongs to. */
    taskRootPath?: string;
}

/** Documents sharing a base name in one folder. */
export interface TaskDocumentGroup {
    baseName: string;
    documents: TaskDocument[];
    isArchived: boolean;
    latestModifiedTime: Date;
}

export interface TaskFolder {
    name: string;
    folderPath: string;
    relativePath: string;
    isArchived: boolean;
    children: TaskFolder[];
    /** Never filled by a scan; kept for the wire shape. */
    tasks: never[];
    documentGroups: TaskDocumentGroup[];
    singleDocuments: TaskDocument[];
    /** Context files in this folder (README.md, CONTEXT.md, ...), when any. */
    contextDocuments?: TaskDocument[];
    /** Absolute filesystem path of the task root this folder belongs to. */
    taskRootPath?: string;
}

function toDocument(doc: Bindings.ScannedTaskDocument, parseStatus: TaskStatusParser | undefined): TaskDocument {
    const out: TaskDocument = {
        baseName: doc.baseName,
        docType: doc.docType ?? undefined,
        fileName: doc.fileName,
        filePath: doc.filePath,
        modifiedTime: new Date(doc.modifiedTime),
        isArchived: doc.isArchived,
        relativePath: doc.relativePath ?? undefined,
    };
    if (parseStatus) {
        out.status = doc.frontmatter !== undefined && doc.frontmatter !== null
            ? parseStatus(doc.frontmatter)
            : undefined;
    }
    return out;
}

function toFolder(folder: Bindings.ScannedTaskFolder, parseStatus: TaskStatusParser): TaskFolder {
    const out: TaskFolder = {
        name: folder.name,
        folderPath: folder.folderPath,
        relativePath: folder.relativePath,
        isArchived: folder.isArchived,
        children: folder.children.map(child => toFolder(child, parseStatus)),
        tasks: [],
        documentGroups: folder.documentGroups.map(group => ({
            baseName: group.baseName,
            documents: group.documents.map(doc => toDocument(doc, parseStatus)),
            isArchived: group.isArchived,
            latestModifiedTime: new Date(group.latestModifiedTime),
        })),
        singleDocuments: folder.singleDocuments.map(doc => toDocument(doc, parseStatus)),
    };
    if (folder.contextDocuments) {
        out.contextDocuments = folder.contextDocuments.map(doc => toDocument(doc, undefined));
    }
    return out;
}

/**
 * The active task tree under `tasksFolder` (no `archive` folders): empty
 * folders included, documents grouped by base name in their folders, context
 * files listed per folder. A missing or unreadable folder is an empty root.
 */
export async function getFullTaskHierarchy(tasksFolder: string, parseStatus: TaskStatusParser): Promise<TaskFolder> {
    return toFolder(await loadNativeForgeTasks().forgeTasksScanHierarchy(tasksFolder), parseStatus);
}

/**
 * The `archive` folder as one navigable node: every archived document as its
 * own groups and singles (relative paths start with `archive`), its folder
 * tree as empty children, no context documents.
 */
export async function scanTaskArchiveFolder(archiveDir: string, parseStatus: TaskStatusParser): Promise<TaskFolder> {
    return toFolder(await loadNativeForgeTasks().forgeTasksScanArchiveFolder(archiveDir), parseStatus);
}

// ============================================================================
// Feature folder
// ============================================================================

export type FeatureFolderFiles = Bindings.FeatureFolderFiles;

/**
 * `related.yaml` (as text, or why it did not read), `plan.md`, `spec.md`,
 * else the first `*.plan.md` / `*.spec.md` in the folder. Rejects with a
 * Node-style error (`code`, `EISDIR: ...`) when a plan or spec exists but
 * does not read.
 */
export async function readFeatureFolder(folderPath: string): Promise<FeatureFolderFiles> {
    try {
        return await loadNativeForgeTasks().forgeTasksReadFeatureFolder(folderPath);
    } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const newline = text.indexOf('\n');
        if (newline < 0) throw error;
        const failure = new Error(text.slice(newline + 1)) as NodeJS.ErrnoException;
        failure.code = text.slice(0, newline);
        throw failure;
    }
}

// ============================================================================
// Prompts
// ============================================================================

/** Sentinel value indicating the AI should choose the target subfolder automatically. */
export const AUTO_FOLDER_SENTINEL = '__auto__';

/** When the AI should pick or create the target subfolder. */
export interface AutoFolderContext {
    /** Absolute path to the target root directory (tasks root or notes/Plans). */
    tasksRoot: string;
    /** Existing subfolder paths relative to tasksRoot (e.g. ["coc", "coc/chat", "forge"]). */
    existingFolders: string[];
}

/** The parts of a feature folder to put in a from-feature prompt. */
export interface SelectedContext {
    description?: string;
    planContent?: string;
    specContent?: string;
    relatedFiles?: string[];
}

export function buildCreateTaskPrompt(description: string, targetPath: string): string {
    return loadNativeForgeTasks().forgeTasksBuildCreatePrompt(description, toForwardSlashes(targetPath));
}

/**
 * An empty name asks the AI to pick the file name. With `autoFolderContext`
 * the AI picks or creates the subfolder instead of a fixed save path.
 */
export function buildCreateTaskPromptWithName(
    name: string | undefined,
    description: string,
    targetPath: string,
    autoFolderContext?: AutoFolderContext,
): string {
    return loadNativeForgeTasks().forgeTasksBuildCreatePromptWithName(
        name, description, toForwardSlashes(targetPath),
        autoFolderContext && toForwardSlashes(autoFolderContext.tasksRoot),
        autoFolderContext?.existingFolders,
    );
}

export function buildCreateFromFeaturePrompt(
    context: SelectedContext,
    focus: string,
    name: string | undefined,
    targetPath: string,
): string {
    return loadNativeForgeTasks().forgeTasksBuildFromFeaturePrompt(
        context.description, context.planContent, context.specContent, context.relatedFiles,
        focus, name, toForwardSlashes(targetPath),
    );
}

/** Prepends the go-deep skill instruction; idempotent. */
export function applyDeepModePrefix(prompt: string): string {
    return loadNativeForgeTasks().forgeTasksApplyDeepPrefix(prompt);
}

export function buildDeepModePrompt(
    context: SelectedContext,
    focus: string,
    name: string | undefined,
    targetPath: string,
): string {
    return applyDeepModePrefix(buildCreateFromFeaturePrompt(context, focus, name, targetPath));
}

export interface PlanSystemPromptOptions {
    /** Absolute path to the target directory for the plan file. */
    targetPath: string;
    /** When true, the AI should auto-select or create a subfolder. */
    autoFolder?: boolean;
    /** Absolute path to the tasks root (required when autoFolder is true). */
    tasksRoot?: string;
    /** Existing subfolder names for auto-folder selection hints. */
    existingFolders?: string[];
}

/** The plan generator's system prompt (append mode): location, naming, structure, plan only. */
export function buildPlanGenerationSystemPrompt(options: PlanSystemPromptOptions): string {
    const { autoFolder, tasksRoot, existingFolders } = options;
    const auto = autoFolder && tasksRoot;
    return loadNativeForgeTasks().forgeTasksBuildSystemPrompt(
        toForwardSlashes(options.targetPath),
        auto ? toForwardSlashes(tasksRoot) : undefined,
        auto ? existingFolders || [] : undefined,
    );
}

export function buildAutoFolderLocationBlock(tasksRoot: string, existingFolders: string[]): string {
    return loadNativeForgeTasks().forgeTasksBuildAutoFolderBlock(tasksRoot, existingFolders);
}
