import { vi } from 'vitest';

// Admin data operations go over ServerService (api/server). Component tests
// fake them the REST-era way: as
// `client.admin.getDataStats|getStorageStatus|wipeData|restart` on the client
// they hand in. Route `adminApi` to those fakes; a client without them uses the
// real RPC client. Tests of api/server itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/server')>();
    type Fn = (...args: unknown[]) => Promise<any>;
    type Fake = {
        admin?: Record<string, Fn | undefined>;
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
