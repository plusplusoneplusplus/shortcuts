/**
 * A repo's task plan files and workspace file previews, in Rust
 * (`rust/core/src/task_files`):
 *
 * - {@link TaskFiles}: the merged tree of a repo's task folders, and reading,
 *   writing, creating, renaming, moving, archiving and deleting what is in
 *   them, plus which extra folders the repo uses;
 * - {@link WorkspacePreviews}: which files of a workspace may be read, and
 *   what a preview of one shows.
 *
 * Pinned by `rust/core/tests/fixtures/task_files/golden.json`. There is no
 * JavaScript fallback.
 */

import * as os from 'os';
import * as url from 'url';
import { toTaskFolder, type TaskFolder, type TaskStatusParser } from './forge-tasks';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const FUNCTIONS = [
    'scanTaskFolders', 'namedTaskFolder', 'readTaskFile', 'writeTaskFile', 'createTaskFolder', 'createTaskFile', 'renameTaskItem',
    'setTaskStatus', 'removeTaskItem', 'moveTaskItem', 'archiveTaskItem', 'taskFolderSettings', 'saveTaskFolderPaths',
    'previewFileTarget', 'previewWorkspaceFile', 'resolveWorkspaceFile', 'embeddableHtmlFile',
] as const;

export type NativeTaskFilesAddon = Pick<typeof Bindings, (typeof FUNCTIONS)[number]>;

/** Load the task files capability, or throw a {@link NativeAddonLoadError}. */
export function loadNativeTaskFiles(): NativeTaskFilesAddon {
    const addon = loadNativeAddon() as Partial<NativeTaskFilesAddon> | null;
    if (FUNCTIONS.every(name => typeof addon?.[name] === 'function')) return addon as NativeTaskFilesAddon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the task files capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Awaits native work, turning a refusal into the error `refused` makes of it. */
async function answer<T>(work: Promise<T>, refused: (message: string, status: number) => Error): Promise<T> {
    try {
        return await work;
    } catch (error) {
        const refusal = /^refused:(\d+)\n([\s\S]*)$/.exec(error instanceof Error ? error.message : '');
        throw refusal ? refused(refusal[2], Number(refusal[1])) : error;
    }
}

// ── Task files ──────────────────────────────────────────────────────────────

/** A failed task operation, with the HTTP-style status to answer. */
export class TaskOpError extends Error {
    constructor(message: string, readonly statusCode: number) {
        super(message);
        this.name = 'TaskOpError';
    }
}

/** A write based on a stale mtime: the file as it is now. */
export class TaskConflictError extends TaskOpError {
    constructor(readonly currentMtime: number, readonly currentContent: string) {
        super('the file changed since it was read', 409);
        this.name = 'TaskConflictError';
    }
}

/** The repo whose task folders an operation is for. */
export type TaskRepoRequest = Bindings.TaskRepoRequest;
/** Where an item ended up, relative to its task folder. */
export type TaskItemPath = Bindings.TaskItemPath;
export type TaskFolderSettings = Bindings.TaskFolderSettingsAnswer;

const taskCall = <T>(work: Promise<T>) => answer(work, (message, status) => new TaskOpError(message, status));

/**
 * One repo's task folders: its own, plus the ones its task settings add.
 * Paths are relative to a task folder; markdown files of the repo outside it
 * can be read, written, renamed and given a status too. A `root` is a task
 * folder's absolute path, or "" for the repo's own.
 */
export class TaskFiles {
    private readonly native = loadNativeTaskFiles();

    constructor(private readonly repo: TaskRepoRequest) {}

    /** The merged task tree of every task folder, archive folders included. */
    async tree(parseStatus: TaskStatusParser): Promise<TaskFolder> {
        return toTaskFolder(await taskCall(this.native.scanTaskFolders(this.repo)), parseStatus);
    }

    /** Absolute path of a task folder, which must be a configured one. */
    rootPath(root: string): Promise<string> {
        return taskCall(this.native.namedTaskFolder(this.repo, root));
    }

    read(path: string, root: string): Promise<Bindings.TaskFileText> {
        return taskCall(this.native.readTaskFile(this.repo, path, root));
    }

    /** Writes an existing file; a changed `expectedMtime` throws {@link TaskConflictError}. */
    async write(path: string, content: string, expectedMtime: number | undefined, root: string): Promise<{ mtime: number }> {
        const { mtime, conflictContent } = await taskCall(this.native.writeTaskFile(this.repo, path, content, expectedMtime, root));
        if (conflictContent !== undefined) throw new TaskConflictError(mtime, conflictContent);
        return { mtime };
    }

    createFolder(parent: string, name: string): Promise<TaskItemPath> {
        return taskCall(this.native.createTaskFolder(this.repo, parent, name));
    }

    /** A pending task: `<name>.md`, or `<name>.<docType>.md`. */
    createTask(folder: string, name: string, docType?: string): Promise<TaskItemPath> {
        return taskCall(this.native.createTaskFile(this.repo, folder, name, docType));
    }

    /** Renames in place, keeping the extension; a document group moves with every member. */
    rename(path: string, newName: string): Promise<TaskItemPath> {
        return taskCall(this.native.renameTaskItem(this.repo, path, newName));
    }

    setStatus(path: string, status: string): Promise<void> {
        return taskCall(this.native.setTaskStatus(this.repo, path, status));
    }

    remove(path: string, root: string): Promise<void> {
        return taskCall(this.native.removeTaskItem(this.repo, path, root));
    }

    /** Moves into a folder of this repo's own task folder, or of `destination`'s. A taken name gets a timestamp. */
    move(source: string, destinationFolder: string, destination?: TaskRepoRequest): Promise<TaskItemPath> {
        return taskCall(this.native.moveTaskItem(this.repo, source, destinationFolder, destination));
    }

    /** Moves into the root's `archive` folder, or back out; the new path. */
    archive(path: string, archived: boolean, root: string): Promise<string> {
        return taskCall(this.native.archiveTaskItem(this.repo, path, archived, root));
    }

    settings(): Promise<TaskFolderSettings> {
        return taskCall(this.native.taskFolderSettings(this.repo));
    }

    /** Saves the extra task folders, which must be in the repo or a trusted folder. */
    saveFolderPaths(folderPaths: string[]): Promise<void> {
        return taskCall(this.native.saveTaskFolderPaths(this.repo, folderPaths));
    }
}

// ── File previews ───────────────────────────────────────────────────────────

/** A preview failure with the HTTP status to answer. */
export class FilePreviewError extends Error {
    constructor(readonly status: 400 | 403 | 404 | 413 | 415 | 500, message: string) {
        super(message);
        this.name = 'FilePreviewError';
    }
}

/** The workspace a preview is for, with what the caller looked up about it. */
export type PreviewRequest = Bindings.PreviewRequest;
/** A path a preview may read, as asked for and as it is on disk. */
export type PreviewTarget = Bindings.PreviewFileTarget;
/** What a path names, without reading it. */
export type ResolvedFile = Bindings.ResolvedWorkspaceFile;

export type FilePreview = { path: string; resolvedWorkspaceId: string; name: string } & (
    | { type: 'directory'; entries: Array<{ name: string; isDirectory: boolean }>; totalEntries: number; truncated: boolean }
    | { type: 'image'; mimeType: string; data: Buffer; size: number }
    | { type: 'image-too-large'; size: number }
    /** `content` is the whole text, when every line was asked for. */
    | { type: 'file'; lines: string[]; totalLines: number; truncated: boolean; language: string; mtime: number; content?: string }
);

const previewCall = <T>(work: Promise<T>) =>
    answer(work, (message, status) => new FilePreviewError(status as FilePreviewError['status'], message));

/**
 * File previews of one workspace. A path is relative to the workspace root
 * (for a project: its members; for a sandbox: its checkouts first) or
 * absolute under the workspace, a member, the data folder, the task folder or
 * a trusted folder. Failures throw {@link FilePreviewError}.
 */
export class WorkspacePreviews {
    private readonly native = loadNativeTaskFiles();

    constructor(private readonly workspace: PreviewRequest) {}

    /** Resolves and checks a path; 404 when it doesn't exist. */
    target(path: string): Promise<PreviewTarget> {
        return previewCall(this.native.previewFileTarget(this.workspace, path));
    }

    /** A file's first `lines` lines (default 20, 0 = all, at most 500), an image, or a folder's first entries. */
    preview(path: string, lines?: number): Promise<FilePreview> {
        return previewCall(this.native.previewWorkspaceFile(this.workspace, path, lines)) as Promise<FilePreview>;
    }

    resolve(path: string): Promise<ResolvedFile> {
        return previewCall(this.native.resolveWorkspaceFile(this.workspace, path));
    }

    /**
     * The real path of an HTML file (a path or `file://` URL) that may be
     * shown in a sandboxed frame: in the workspace, its outputs folder, a
     * trusted folder, or `~/.codex` and `~/.claude`.
     */
    async html(path: string): Promise<string> {
        let file = path;
        if (path.toLowerCase().startsWith('file://')) {
            try {
                file = url.fileURLToPath(path);
            } catch {
                throw new FilePreviewError(400, 'Invalid path');
            }
        }
        return previewCall(this.native.embeddableHtmlFile(this.workspace, file, os.homedir()));
    }
}
