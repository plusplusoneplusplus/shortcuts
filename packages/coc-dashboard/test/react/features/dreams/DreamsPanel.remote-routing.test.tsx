/**
 * @vitest-environment jsdom
 *
 * Regression tests: the Dreams panel must read and write the dream store and the
 * per-repo preferences on the clone's OWN server, not the local origin.
 *
 * Bug: DreamsPanel called everything through the bare getSpaCocClient(), which
 * always targets the LOCAL server. Neither failure mode is a 404 — both are
 * silent wrong-host data:
 *   • Dream reads never resolve the workspace, so a remote clone id hit the
 *     local dream store and got an EMPTY card list.
 *   • /workspaces/:id/preferences is keyed by id only, so "Enable Dreams for this
 *     workspace" wrote a preference file on the local server and the remote server
 *     that actually runs the dream never saw it.
 *
 * Fix: route every workspace-scoped call through getCocClientForWorkspace(workspaceId).
 * A local (unregistered) workspace still resolves to the default page-origin
 * client — byte-for-byte unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
    registerCloneBaseUrls,
    resetCloneRegistryForTests,
} from '../../../../src/react/repos/cloneRegistry';

vi.mock('../../../../src/react/utils/config', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../../src/react/utils/config')>()),
    isDreamsEnabled: () => true,
}));

import { DreamsPanel } from '../../../../src/react/features/dreams/DreamsPanel';

const REMOTE_WS = 'ws-remote-dreams';
const REMOTE_BASE = 'http://127.0.0.1:4001';
const LOCAL_WS = 'ws-local-dreams';

function jsonResponse(data: unknown): Partial<Response> {
    return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => data,
        text: async () => JSON.stringify(data),
    };
}

interface Call { url: string; method: string; body: string }

/** Connect sends its JSON body as bytes. */
const bodyText = (body: unknown) => typeof body === 'string' ? body
    : ArrayBuffer.isView(body) ? Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8') : '';

function makeFetchSpy(calls: Call[]) {
    return vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), body: bodyText(init?.body) });
        if (url.includes('/preferences')) {
            return Promise.resolve(jsonResponse({ dreams: { enabled: true } }));
        }
        if (url.includes('/rpc/coc.v1.AutomationService/ListDreamCards')) {
            return Promise.resolve(jsonResponse({ cards: [], automationId: 'dreams-automation-id' }));
        }
        if (url.includes('/rpc/coc.v1.AutomationService/RunAutomation')) {
            return Promise.resolve(jsonResponse({ run: { id: 'task-dream-1', taskId: 'task-dream-1', status: 'AUTOMATION_RUN_STATUS_RUNNING' } }));
        }
        return Promise.resolve(jsonResponse({}));
    });
}

/** REST calls under /workspaces/:id/ and RPC calls naming the workspace in their body. */
const wsScoped = (calls: Call[], wsId: string) =>
    calls.filter(c => c.url.includes(`/workspaces/${wsId}/`) || (c.url.includes('/rpc/') && c.body.includes(`"${wsId}"`)));

/** The ListDreamCards call for a workspace (its repo id rides in the body). */
const listCardsCall = (calls: Call[], wsId: string) =>
    calls.find(c => c.url.includes('/rpc/coc.v1.AutomationService/ListDreamCards') && c.body.includes(`"repoId":"${wsId}"`));

describe('DreamsPanel — remote-clone request routing', () => {
    let calls: Call[];

    beforeEach(() => {
        resetCloneRegistryForTests();
        calls = [];
        vi.stubGlobal('fetch', makeFetchSpy(calls));
    });

    afterEach(() => {
        resetCloneRegistryForTests();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('regression: reads repo preferences and the dream cards from the remote clone server', async () => {
        registerCloneBaseUrls([{ workspaceId: REMOTE_WS, baseUrl: REMOTE_BASE }]);

        render(<DreamsPanel workspaceId={REMOTE_WS} />);

        await waitFor(() => {
            expect(!!listCardsCall(calls, REMOTE_WS)).toBe(true);
        });

        const prefs = calls.find(c => c.url.includes(`/workspaces/${REMOTE_WS}/preferences`));
        expect(prefs).toBeTruthy();
        // A local-origin read returns the LOCAL server's prefs, so the panel showed
        // "workspace dreaming is off" for an enabled remote repo.
        expect(prefs!.url.startsWith(REMOTE_BASE)).toBe(true);

        const cards = listCardsCall(calls, REMOTE_WS);
        // A local-origin list answers 200 with an EMPTY card list — silently wrong.
        expect(cards!.url.startsWith(REMOTE_BASE)).toBe(true);

        // No workspace-scoped call falls through to the local origin.
        expect(wsScoped(calls, REMOTE_WS).length).toBeGreaterThan(1);
        for (const c of wsScoped(calls, REMOTE_WS)) {
            expect(c.url.startsWith(REMOTE_BASE)).toBe(true);
        }
    });

    it('regression: "Run dreams now" enqueues on the remote clone server, never the local one', async () => {
        registerCloneBaseUrls([{ workspaceId: REMOTE_WS, baseUrl: REMOTE_BASE }]);

        render(<DreamsPanel workspaceId={REMOTE_WS} />);
        await waitFor(() => {
            expect(!!listCardsCall(calls, REMOTE_WS)).toBe(true);
        });

        fireEvent.click(await screen.findByTestId('dreams-run-now'));

        await waitFor(() => {
            expect(calls.some(c => c.url.includes('/rpc/coc.v1.AutomationService/RunAutomation'))).toBe(true);
        });

        const run = calls.find(c => c.url.includes('/rpc/coc.v1.AutomationService/RunAutomation'))!;
        expect(run.method).toBe('POST');
        expect(run.url.startsWith(REMOTE_BASE)).toBe(true);
    });

    it('a local (unregistered) workspace keeps using the local origin', async () => {
        render(<DreamsPanel workspaceId={LOCAL_WS} />);

        await waitFor(() => {
            expect(!!listCardsCall(calls, LOCAL_WS)).toBe(true);
        });

        const local = wsScoped(calls, LOCAL_WS);
        expect(local.length).toBeGreaterThan(1);
        for (const c of local) {
            expect(c.url.startsWith(REMOTE_BASE)).toBe(false);
            expect(c.url.startsWith('http')).toBe(false);
        }
    });
});
