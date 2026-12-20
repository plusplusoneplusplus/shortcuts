import * as fs from 'fs';
import * as path from 'path';
import { type SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { SANDBOX_CLOSED_MESSAGE } from '@plusplusoneplusplus/coc-native';

/** A prepared checkout is passed only within one dispatch, never in task payloads. */
export async function executionSandbox(
    workspaceId: string | undefined,
    prepare: ((workspaceId: string | undefined) => Promise<SandboxInfo | undefined>) | undefined,
    prepared?: SandboxInfo,
): Promise<SandboxInfo | undefined> {
    if (!prepared) {return prepare?.(workspaceId);}
    if (prepared.workspaceId !== workspaceId) {throw new Error('The prepared sandbox does not own this execution');}
    return prepared;
}

function savedSandboxRoot(previous: string, id: string): string | undefined {
    let root = path.resolve(previous);
    while (path.basename(root) !== id && path.dirname(root) !== root) {
        root = path.dirname(root);
    }
    return path.basename(root) === id ? root : undefined;
}

/** Rebase only paths owned by this stable sandbox identity, never another checkout. */
export function sandboxExecutionPath(sandbox: SandboxInfo, previous?: string): string {
    if (fs.lstatSync(sandbox.rootPath).isSymbolicLink()) {
        throw new Error('The sandbox root is a symbolic link');
    }
    let target = sandbox.rootPath;
    if (previous) {
        const root = savedSandboxRoot(previous, sandbox.id);
        if (!root) {
            throw new Error('The saved execution path does not belong to this sandbox');
        }
        target = path.join(sandbox.rootPath, path.relative(root, path.resolve(previous)));
    }
    const root = fs.realpathSync(sandbox.rootPath);
    const actual = fs.realpathSync(target);
    const relative = path.relative(root, actual);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
        || !fs.statSync(actual).isDirectory()) {
        throw new Error('The restored execution directory is outside this sandbox or is not a directory');
    }
    return target;
}

export function sandboxExecutionPaths(
    sandbox: SandboxInfo,
    paths: { workingDirectory?: string; folderPath?: string },
): { workingDirectory: string; folderPath?: string } {
    const ownedFolder = paths.folderPath && savedSandboxRoot(paths.folderPath, sandbox.id);
    return {
        workingDirectory: sandboxExecutionPath(sandbox, paths.workingDirectory ?? (ownedFolder ? paths.folderPath : undefined)),
        ...(paths.folderPath ? { folderPath: ownedFolder ? sandboxExecutionPath(sandbox, paths.folderPath) : paths.folderPath } : {}),
    };
}

/** The text stored on a chat whose sandbox could not be prepared: the plain sentence when it is gone for good. */
export function sandboxPrepareFailure(prefix: string, error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message === SANDBOX_CLOSED_MESSAGE ? message : `${prefix}${message}`;
}

/** A sandbox chat never hands a provider a folder that is gone. */
export function assertSandboxFolderExists(workspaceId: string | undefined, workingDirectory: string | undefined): void {
    if (workspaceId?.startsWith('sandbox-') && workingDirectory && !fs.existsSync(workingDirectory)) {
        throw new Error(SANDBOX_CLOSED_MESSAGE);
    }
}
