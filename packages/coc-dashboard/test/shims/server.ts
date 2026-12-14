import { vi } from 'vitest';

// Server info and admin data go over ServerService / AdminService
// (api/server). Component tests fake them the REST-era way: as
// `client.health.get` / `client.admin.getVersion|getDataStats|getStorageStatus|wipeData|restart`
// on the client they hand in, or as fetches to `/api/health` and
// `/api/admin/version`. Route `getServerInfo` / `adminApi` to those fakes; a
// client with neither uses the real RPC client. Tests of api/server itself call
// `vi.unmock` on this module.
vi.mock('../../src/react/api/server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/server')>();
    type Fn = (...args: unknown[]) => Promise<any>;
    type Fake = {
        health?: { get?: Fn };
        admin?: Record<string, Fn | undefined>;
        request?: Fn;
        options?: never;
    };
    const num = (...values: unknown[]): number => {
        for (const v of values) { if (typeof v === 'number') return v; }
        return 0;
    };
    const counts = (d: Record<string, any> = {}) => ({
        processes: num(d.processes, d.deletedProcesses, d.processCount, d.stats?.processes),
        workspaces: num(d.workspaces, d.deletedWorkspaces, d.stats?.workspaces),
        queues: num(d.queues, d.deletedQueues),
        schedules: num(d.schedules, d.deletedSchedules),
        gitOps: num(d.gitOps, d.deletedGitOps),
        repoPreferences: num(d.repoPreferences, d.deletedRepoPreferences),
        preferences: d.preferences ?? d.deletedPreferences ?? false,
        preservedFiles: d.preservedFiles ?? [],
        errors: d.errors ?? [],
    });
    return {
        ...actual,
        getServerInfo: (async (client: Fake, options: { signal?: AbortSignal; fields?: 'all' | 'identity' } = {}) => {
            const health = client.health?.get
                ? await client.health.get({ signal: options.signal })
                : client.request ? await client.request('/health', { signal: options.signal }) : undefined;
            // Identity checks read only the identity: no extra version read.
            const version = options.fields === 'identity' ? undefined : client.admin?.getVersion
                ? await client.admin.getVersion(options).catch(() => undefined)
                : client.request ? await client.request('/admin/version', options).catch(() => undefined) : undefined;
            if (health === undefined && version === undefined) return actual.getServerInfo(client as never, options);
            return {
                serverIdentity: health?.serverIdentity,
                dashboardBuild: health?.dashboardBuild,
                processCount: num(health?.processCount),
                uptime: typeof health?.uptime === 'number' ? health.uptime : undefined,
                version: version?.version,
                commit: version?.commit,
            };
        }) as typeof actual.getServerInfo,
        adminApi: ((client: Fake) => {
            const admin = client.admin;
            if (!admin) return actual.adminApi(client as never);
            const real = () => actual.adminApi(client as never);
            return {
                async getDataStats(options?: { signal?: AbortSignal }) {
                    const fake = admin.getStorageStatus ?? admin.getDataStats;
                    if (!fake) return real().getDataStats(options);
                    const d = await fake(options);
                    return { ...counts(d), backend: d?.backend ?? 'sqlite', ...(d?.dbPath ? { dbPath: d.dbPath } : {}) };
                },
                async wipeData() {
                    return admin.wipeData ? counts(await admin.wipeData({})) : real().wipeData();
                },
                async restart() {
                    if (admin.restart) await admin.restart(); else await real().restart();
                },
            };
        }) as typeof actual.adminApi,
    };
});
