/**
 * Fakes one repo's git summary on ProjectService.ListRepos (`git`), the read
 * behind the dashboard's git-info (Git tab availability, branch chips), so a
 * seeded workspace that is not a real checkout can look like one.
 */
import type { Page } from '@playwright/test';

export interface FakeRepoGit {
    isGitRepo?: boolean;
    branch?: string;
    dirty?: boolean;
    ahead?: number;
    behind?: number;
    upstream?: string;
    remoteUrl?: string | null;
}

export async function routeRepoGit(page: Page, wsId: string, git: FakeRepoGit): Promise<void> {
    await page.route(url => url.pathname.endsWith('/rpc/coc.v1.ProjectService/ListRepos'), async route => {
        const body = route.request().postDataJSON() as { ids?: string[]; git?: boolean } | null;
        if (!body?.git || !(body.ids ?? []).includes(wsId)) {return route.fallback();}
        const real = await route.fetch();
        const json = real.ok() ? await real.json() as { repos?: Array<{ id: string; git?: unknown }> } : { repos: [] };
        const repos = (json.repos ?? []).filter(r => r.id !== wsId);
        const fake = { id: wsId, name: wsId, git: { isGitRepo: true, ...git, remoteUrl: git.remoteUrl ?? '' } };
        const order = body.ids ?? [];
        repos.push(fake);
        repos.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        await route.fulfill({ json: { repos } });
    });
}
