/**
 * Repos (the old "workspaces") are served by ProjectService now. Specs that
 * seeded or read the registry over `/api/workspaces` use these helpers, and
 * page fakes match the RPC paths below.
 */

import type { Route } from '@playwright/test';

const SERVICE = '/rpc/coc.v1.ProjectService/';

/** Page route pattern for the dashboard's repo list. */
export const LIST_REPOS_ROUTE = `**${SERVICE}ListRepos`;
/** Page route pattern for repo registration. */
export const CREATE_REPO_ROUTE = `**${SERVICE}CreateRepo`;

export interface SeedRepo {
    id?: string;
    name?: string;
    rootPath: string;
    color?: string;
    remoteUrl?: string;
}

/** One row of ListRepos `all` (Connect JSON leaves out empty fields). */
export interface RepoRow {
    id: string;
    name?: string;
    rootPath?: string;
    remoteUrl?: string;
    color?: string;
    copyPath?: string;
    isGitRepo?: boolean;
    description?: string;
    [key: string]: unknown;
}

async function call<T>(serverUrl: string, method: string, body: unknown): Promise<T> {
    const res = await fetch(`${serverUrl}${SERVICE}${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) { throw new Error(`${method} failed: ${res.status} ${text}`); }
    return (text ? JSON.parse(text) : {}) as T;
}

/** Register a repo folder (the old `POST /api/workspaces`). */
export async function registerRepo(serverUrl: string, repo: SeedRepo): Promise<RepoRow> {
    return (await call<{ repo: RepoRow }>(serverUrl, 'CreateRepo', repo)).repo;
}

/** Every registered workspace row, project workspaces included (the old `GET /api/workspaces`). */
export async function listRepoRows(serverUrl: string): Promise<RepoRow[]> {
    return (await call<{ repos?: RepoRow[] }>(serverUrl, 'ListRepos', { all: true })).repos ?? [];
}

/** Forget a repo (the old `DELETE /api/workspaces/:id`). */
export async function deleteRepo(serverUrl: string, id: string): Promise<void> {
    await call(serverUrl, 'DeleteRepo', { id });
}

/** Answer the dashboard's ListRepos with these rows. */
export function fulfillRepoList(route: Route, rows: RepoRow[]): Promise<void> {
    return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ repos: rows.map(r => ({ copyPath: r.rootPath, isGitRepo: true, ...r })) }),
    });
}

/** Answer an RPC with a Connect error. */
export function fulfillConnectError(route: Route, status: number, code: string, message: string): Promise<void> {
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code, message }) });
}
