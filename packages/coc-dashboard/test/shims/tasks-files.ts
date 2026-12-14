import { vi } from 'vitest';

// Task files go over FileService (TASKS root) and SettingService
// (api/tasksFiles). Component tests fake them either as `client.tasks.<op>`
// (or `client.preferences.getTaskSettings`/`updateTaskSettings`) on the client
// they hand in, or as fetches to the old `/api/workspaces/:id/tasks*` routes;
// route `tasksFiles(client)` to the first, else to a test-only REST client
// (test/helpers/rest-tasks-client.ts). Tests of api/tasksFiles itself call
// `vi.unmock` on this module.
vi.mock('../../src/react/api/tasksFiles', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/tasksFiles')>();
    const { restTasksFor } = await import('../helpers/rest-tasks-client');
    const preferenceAliases: Record<string, string> = { getSettings: 'getTaskSettings', updateSettings: 'updateTaskSettings' };
    return {
        ...actual,
        tasksFiles: ((client: { tasks?: Record<string, unknown>; preferences?: Record<string, unknown>; options: never }) => {
            let rest: Record<PropertyKey, unknown> | undefined;
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = client.tasks?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(client.tasks);
                    const alias = preferenceAliases[prop as string];
                    const pref = alias ? client.preferences?.[alias] : undefined;
                    if (typeof pref === 'function') return pref.bind(client.preferences);
                    rest ??= restTasksFor(client) as unknown as Record<PropertyKey, unknown>;
                    const method = rest[prop];
                    return typeof method === 'function' ? method.bind(rest) : method;
                },
            });
        }) as unknown as typeof actual.tasksFiles,
    };
});
