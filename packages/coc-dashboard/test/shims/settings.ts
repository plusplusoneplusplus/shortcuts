import { vi } from 'vitest';

// Settings now travel over the SettingService RPC (src/react/api/settings.ts).
// Most component tests fake a CocClient (`preferences.getGlobal`,
// `admin.getConfig`, …) or stub `fetch` with the REST paths those methods
// used to hit. This shim keeps those fakes meaningful: each settings call goes
// to the fake client method when the owner (or the mocked SPA client) has one,
// and otherwise to `owner.request(<legacy path>)`, which reaches the stubbed
// fetch. Tests of the module itself opt out with
// `vi.unmock('../../src/react/api/settings')`.
vi.mock('../../src/react/api/settings', async () => {
    type Owner = any;
    // Resolved through the test's own mock of cocClient, when it has one.
    // Read lazily: many tests mock cocClient without getSpaCocClient, and touching a
    // missing export on a vitest mock throws.
    const cocClient = await import('../../src/react/api/cocClient');
    const via = (
        owner: Owner | undefined,
        domain: string,
        methods: string[],
        args: unknown[],
        path: string,
        init?: { method: string; body?: unknown },
    ): Promise<any> => {
        const o: Owner = owner ?? cocClient.getSpaCocClient();
        for (const name of methods) {
            const fn = o?.[domain]?.[name];
            if (typeof fn === 'function') {return fn.apply(o[domain], args);}
        }
        return o.request(path, init);
    };
    const repoPath = (id: string) => `/workspaces/${encodeURIComponent(id)}/preferences`;
    return {
        getPromptAutocompleteStatus: async () => ({}),
        getUserPreferences: (owner?: Owner) =>
            via(owner, 'preferences', ['getGlobal'], [], '/preferences'),
        patchUserPreferences: (patch: object, owner?: Owner) =>
            via(owner, 'preferences', ['patchGlobal', 'updateGlobal'], [patch], '/preferences', { method: 'PATCH', body: { ...patch } }),
        replaceUserPreferences: (prefs: object, owner?: Owner) =>
            via(owner, 'preferences', ['replaceGlobal'], [prefs], '/preferences', { method: 'PUT', body: { ...prefs } }),
        getWorkspaceSettings: (id: string, owner?: Owner) =>
            via(owner, 'preferences', ['getRepo'], [id], repoPath(id)),
        patchWorkspaceSettings: (id: string, patch: object, owner?: Owner) =>
            via(owner, 'preferences', ['patchRepo', 'updateRepo'], [id, patch], repoPath(id), { method: 'PATCH', body: { ...patch } }),
        getServerConfig: (owner?: Owner) =>
            via(owner, 'admin', ['getConfig'], [], '/admin/config'),
        updateServerConfig: (update: object, owner?: Owner) =>
            via(owner, 'admin', ['updateConfig'], [update], '/admin/config', { method: 'PUT', body: update }),
    };
});
