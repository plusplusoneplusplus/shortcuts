/**
 * Which sandbox repo a sandbox chat's pull request tools act on.
 *
 * A sandbox chat's workspace (`sandbox-<id>`) is the sandbox root: a plain
 * folder holding one worktree per repo, not a Git repo. PR tools must act on
 * one of those worktrees, picked from the sandbox's own record: never a
 * registered workspace (the project's own checkouts) or any other path.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { SandboxInfo, SandboxRepo } from '@plusplusoneplusplus/coc-shared/coc';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import type { RepoInfo } from '../repos/types';

export type SandboxPullRequestRepoSelection =
    | { ok: true; repo: SandboxRepo; root: string }
    | { ok: false; code: 'repository-selection-required' | 'invalid-repository'; error: string; repositories: string[] };

function realDir(p: string): string | undefined {
    try {
        const real = fs.realpathSync.native(p);
        return fs.statSync(real).isDirectory() ? real : undefined;
    } catch {
        return undefined;
    }
}

function isInside(child: string, parent: string): boolean {
    const rel = path.relative(parent, child);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Pick the writable sandbox repo for a PR: the one named by `name` (its folder
 * name), else the only writable repo. Its worktree must still be a folder
 * inside the sandbox root.
 */
export function selectSandboxPullRequestRepo(record: SandboxInfo | undefined, name?: string): SandboxPullRequestRepoSelection {
    const writable = (record?.repos ?? []).filter(repo => !repo.readOnly);
    const repositories = writable.map(repo => repo.name);
    const fail = (code: 'repository-selection-required' | 'invalid-repository', error: string): SandboxPullRequestRepoSelection =>
        ({ ok: false, code, error, repositories });
    if (!record || record.status !== 'ready') {return fail('invalid-repository', 'This chat\'s sandbox is not ready.');}

    let repo: SandboxRepo | undefined;
    if (name !== undefined) {
        repo = record.repos.find(candidate => candidate.name === name);
        if (!repo) {return fail('invalid-repository', `This sandbox has no repo named ${JSON.stringify(name)}. Use one of its writable repos: ${repositories.join(', ') || '(none)'}.`);}
        if (repo.readOnly) {return fail('invalid-repository', `The sandbox repo ${JSON.stringify(name)} is read-only.`);}
    } else if (writable.length === 1) {
        repo = writable[0];
    } else {
        return fail(writable.length === 0 ? 'invalid-repository' : 'repository-selection-required',
            writable.length === 0 ? 'This sandbox has no writable repo.' : 'This sandbox has more than one writable repo. Name one with `repository`.');
    }

    const sandboxRoot = realDir(record.rootPath);
    const root = realDir(repo.path);
    if (!sandboxRoot || !root || !isInside(root, sandboxRoot)) {
        return fail('invalid-repository', `The sandbox repo ${JSON.stringify(repo.name)} is not checked out in this sandbox.`);
    }
    return { ok: true, repo, root };
}

/** Canonical origin id of a sandbox repo, from the URL the sandbox cloned. */
export function sandboxRepoOriginId(record: Pick<SandboxInfo, 'workspaceId'>, repo: Pick<SandboxRepo, 'url'>): string {
    return resolveCanonicalOriginId({ remoteUrl: repo.url, workspaceId: record.workspaceId });
}

/**
 * The sandbox repo a PR origin belongs to, as a `RepoInfo` for the PR
 * services (sandbox repos are not registered workspaces). Writable repos win.
 */
export function sandboxRepoInfoForOrigin(record: SandboxInfo | undefined, originId: string): RepoInfo | undefined {
    if (!record || record.status === 'removed') {return undefined;}
    const repos = [...record.repos].sort((a, b) => Number(a.readOnly) - Number(b.readOnly));
    const repo = repos.find(candidate => sandboxRepoOriginId(record, candidate) === originId);
    return repo ? {
        id: record.workspaceId,
        name: repo.name,
        localPath: repo.path,
        remoteUrl: repo.url,
        headSha: repo.baseSha ?? '',
        clonedAt: record.createdAt,
    } : undefined;
}
