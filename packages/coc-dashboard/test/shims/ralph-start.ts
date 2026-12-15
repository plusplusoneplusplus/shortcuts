import { vi } from 'vitest';

// Ralph launch / Start / approval / promote go over AutomationService.CreateAutomation ralph
// (api/ralphStart), but component tests fake the old REST wire: `fetch` stubs
// on `<apiBase>/ralph-launch(/capabilities)` and
// `<apiBase>/processes/:id/ralph-start(/approval)`, and
// `client.processes.promoteToRalph` fakes. Route the api module to those.
// Tests of api/ralphStart itself call `vi.unmock` on it.
vi.mock('../../src/react/api/ralphStart', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/ralphStart')>();
    const post = async (url: string, body: unknown) => {
        const resp = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        // Test fakes often give only `ok` + `json()`.
        let parsed: any;
        try {
            if (typeof resp.json === 'function') {parsed = await resp.json();}
            else if (typeof resp.text === 'function') { const t = await resp.text(); parsed = t ? JSON.parse(t) : undefined; }
        } catch { parsed = undefined; }
        if (!resp.ok) {throw Object.assign(new Error(parsed?.error || `HTTP ${resp.status}`), { status: resp.status });}
        return parsed ?? {};
    };
    const byId = (apiBase: string, id: string, suffix: string) => `${apiBase}/processes/${encodeURIComponent(id)}/${suffix}`;
    return {
        ...actual,
        ralphCapabilities: async (apiBase: string) => {
            const resp = await fetch(`${apiBase}/ralph-launch/capabilities`);
            if (!resp.ok) {throw new Error(`HTTP ${resp.status}`);}
            return resp.json();
        },
        launchRalph: (apiBase: string, body: unknown) => post(`${apiBase}/ralph-launch`, body),
        startRalphFromInterview: (apiBase: string, id: string, body: unknown) => post(byId(apiBase, id, 'ralph-start'), body),
        reserveRalphStart: (apiBase: string, id: string, body: unknown) => post(byId(apiBase, id, 'ralph-start/approval'), body),
        recordRalphStartAdmitted: (apiBase: string, id: string, requestId: string, execution: unknown) =>
            post(byId(apiBase, id, 'ralph-start/approval'), { action: 'admitted', requestId, execution }),
        promoteToRalph: ((client: { processes?: { promoteToRalph?: (...a: unknown[]) => Promise<unknown> } }, id: string, body: unknown) => {
            const fake = client.processes?.promoteToRalph;
            return fake ? fake.call(client.processes, id, body) : actual.promoteToRalph(client as never, id, body as never);
        }) as typeof actual.promoteToRalph,
    };
});
