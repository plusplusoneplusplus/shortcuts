import * as fs from 'fs';
import { type SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { runSandboxOpSync, SANDBOX_CLOSED_MESSAGE } from '@plusplusoneplusplus/coc-native';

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

/** The fields the native path rules read. */
const place = ({ id, rootPath }: SandboxInfo) => ({ id, rootPath });

/** Rebase only paths owned by this stable sandbox identity, never another checkout. */
export function sandboxExecutionPath(sandbox: SandboxInfo, previous?: string): string {
    return runSandboxOpSync('paths.sandbox', { cwd: process.cwd(), sandbox: place(sandbox), previous });
}

export function sandboxExecutionPaths(
    sandbox: SandboxInfo,
    paths: { workingDirectory?: string; folderPath?: string },
): { workingDirectory: string; folderPath?: string } {
    const { workingDirectory, folderPath } = paths;
    return runSandboxOpSync('paths.execution', { cwd: process.cwd(), sandbox: place(sandbox), workingDirectory, folderPath });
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
