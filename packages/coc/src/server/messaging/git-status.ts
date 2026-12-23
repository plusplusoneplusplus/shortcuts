import * as path from 'node:path';
import {
    describeGitFailure, formatGitReply, formatGitSummary, loadNativeGit, readGitChanges, runRepoGit,
    type NativeGitRepositoryStatus, type NativeGitStatusEntry,
} from '@plusplusoneplusplus/coc-native';
import type { WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { isRepoGroupWorkspaceId, readRepoGroup } from '../workspaces/repo-group-workspace';

export interface MessagingGitStatus {
    branch: NativeGitRepositoryStatus;
    entries: NativeGitStatusEntry[];
    conflicts: number;
    trackingAvailable: boolean;
}

export type MessagingGitStatusReader = (rootPath: string) => Promise<MessagingGitStatus>;

/** Reuse native parsers without the UI services' empty-success fallbacks or safe.directory writes. */
export const readMessagingGitStatus: MessagingGitStatusReader = async rootPath => {
    const addon = loadNativeGit();
    // Host or WSL distro, decided in Rust; no safe.directory write.
    const run = (args: string[]) => runRepoGit(args, rootPath, { timeout: 15_000, maxBuffer: 50 * 1024 * 1024, safeDirectory: false });
    const metadata = await run(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all']);
    const changes = await run(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all']);
    const { ordinary, conflicts, tracking } = readGitChanges(metadata, changes);
    return {
        branch: await addon.parseGitBranchStatus(metadata),
        entries: await addon.parseGitStatusPorcelain(ordinary),
        conflicts,
        trackingAvailable: tracking,
    };
};

function statusSummary({ branch, entries, conflicts, trackingAvailable }: MessagingGitStatus): string {
    const count = (stage: string) => entries.filter(entry => entry.stage === stage).length;
    const reliable = trackingAvailable && !branch.isDetached && !branch.unborn && !!branch.trackingBranch;
    return formatGitSummary({
        staged: count('staged'), unstaged: count('unstaged'), untracked: count('untracked'), conflicts,
        ahead: reliable ? branch.ahead : undefined,
    });
}

/** The supplied registry is the caller's access scope; group membership never widens it. */
export async function localGitStatusReply(
    workspaces: readonly WorkspaceInfo[], dataDir?: string,
    readStatus: MessagingGitStatusReader = readMessagingGitStatus,
    escape: (text: string) => string = text => text,
): Promise<string> {
    const local = workspaces.filter(ws => !ws.id.startsWith('remote:'));
    const visible = new Map(local.map(ws => [ws.id, ws]));
    const repos = new Map<string, WorkspaceInfo>();
    const notices: string[] = [];
    const add = (ws: WorkspaceInfo) => {
        if (!ws.virtual && !isRepoGroupWorkspaceId(ws.id)) {
            const key = ws.rootPath ? path.resolve(ws.rootPath) : ws.id;
            if (!repos.has(key)) repos.set(key, ws);
        }
    };
    for (const ws of local) {
        if (!isRepoGroupWorkspaceId(ws.id)) { add(ws); continue; }
        const group = dataDir ? readRepoGroup(dataDir, ws.id) : undefined;
        if (!group) {
            notices.push(`${escape(ws.name || ws.id)}: group membership unavailable`);
            continue;
        }
        for (const id of group.members) {
            const member = visible.get(id);
            if (member) add(member);
        }
    }
    const lines: string[] = [];
    for (const ws of repos.values()) {
        const label = escape(ws.name || ws.id);
        if (!ws.rootPath) { lines.push(`${label}: repository path unavailable`); continue; }
        try {
            lines.push(`${label} - ${statusSummary(await readStatus(ws.rootPath))}`);
        } catch (error) {
            console.error('[messaging] Git status failed:', ws.id, error);
            lines.push(`${label}: ${describeGitFailure(error instanceof Error ? error.message : '')}`);
        }
    }
    return formatGitReply(repos.size, [...lines, ...notices]);
}
