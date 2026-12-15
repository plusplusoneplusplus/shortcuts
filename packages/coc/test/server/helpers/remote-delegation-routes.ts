/**
 * A destination's remote delegation API for server suites: the real
 * ServerService delegation RPCs (with GetServer for the sender's identity
 * checks) mounted as a route, plus REST-shaped test routes at the old
 * `/api/remote-delegations/*` paths so suites can post claims directly and
 * read the protocol's HTTP status (400 nothing admitted, 403 foreign owner,
 * 404 no receipt, 503 reconcile first). The server itself serves only the RPCs.
 */
import { createRemoteDelegationOps, RemoteDelegationRequestError, type RemoteDelegationOps } from '../../../src/server/delegation/remote-delegation-ops';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerServerService } from '../../../src/server/rpc/server-service';
import { readJsonBody, sendError, sendJson, type Route } from '../../../src/server/shared/router';

export const REMOTE_DELEGATION_LAUNCH_PATH = '/api/remote-delegations/launch';
export const REMOTE_DELEGATION_FOLLOW_UP_PATH = '/api/remote-delegations/follow-up';
export const REMOTE_DELEGATION_RECEIPT_PATH = '/api/remote-delegations/receipt';

export interface RemoteDelegationTestControls {
    ops: RemoteDelegationOps;
    /** Serves the ServerService RPCs; the shared router only dispatches /api/*, so listeners call this for /rpc/ paths. */
    rpc: (req: Parameters<Route['handler']>[0], res: Parameters<Route['handler']>[1]) => void;
    /** Replace the Server.delegation capabilities GetServer reports; return undefined for "not supported". */
    capabilities?: () => ReturnType<RemoteDelegationOps['capabilities']> | { version: number; results: boolean; senderPolling: boolean; serverIdentity: string };
}

export function registerRemoteDelegationRoutes(routes: Route[], options: Parameters<typeof createRemoteDelegationOps>[0]): RemoteDelegationTestControls {
    const ops = createRemoteDelegationOps(options);
    const controls: RemoteDelegationTestControls = { ops, rpc: () => {} };
    const served: RemoteDelegationOps = {
        capabilities: () => (controls.capabilities ? controls.capabilities() : ops.capabilities()) as ReturnType<RemoteDelegationOps['capabilities']>,
        admit: (claim, intent) => ops.admit(claim, intent),
        receipt: claim => ops.receipt(claim),
    };
    const rpc = createRpcHandler(router => registerServerService(router, {
        getName: () => 'destination', version: 'test', identity: options.admissions.serverIdentity, startedAt: new Date(), delegation: served,
    }));
    controls.rpc = (req, res) => { rpc(req, res); };

    const answer = async (res: Parameters<Route['handler']>[1], work: () => Promise<unknown>, status = 200) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            sendJson(res, await work(), status);
        } catch (error) {
            if (error instanceof RemoteDelegationRequestError) sendError(res, error.status, error.message);
            else sendError(res, 503, 'Remote admission is unavailable.');
        }
    };
    /** The old routes took launches (and Ralph runs) and follow-ups on separate paths. */
    const admit = (followUp: boolean) => async (req: Parameters<Route['handler']>[0], res: Parameters<Route['handler']>[1]) => {
        let body: { claim?: { kind?: unknown }; intent?: unknown } = {};
        try { body = await readJsonBody(req, 1_065_000) ?? {}; } catch { /* refused below */ }
        // The RPC takes only claim and intent; the old envelope refused anything else (a callback URL above all).
        const extra = body && typeof body === 'object' && Object.keys(body).some(key => key !== 'claim' && key !== 'intent');
        if (extra || (body?.claim?.kind === 'follow-up') !== followUp) {
            res.setHeader('Cache-Control', 'no-store');
            return sendError(res, 400, followUp ? 'Invalid remote follow-up admission.' : 'Invalid remote launch admission.');
        }
        await answer(res, () => ops.admit(JSON.stringify(body.claim ?? null), JSON.stringify(body.intent ?? null)), 202);
    };
    if (options.launch) routes.push({ method: 'POST', pattern: REMOTE_DELEGATION_LAUNCH_PATH, handler: admit(false) });
    routes.push({ method: 'POST', pattern: REMOTE_DELEGATION_FOLLOW_UP_PATH, handler: admit(true) });
    routes.push({
        method: 'POST', pattern: REMOTE_DELEGATION_RECEIPT_PATH,
        handler: async (req, res) => {
            let claim: unknown = null;
            try { claim = await readJsonBody(req, 16_384); } catch { /* refused below */ }
            await answer(res, () => ops.receipt(JSON.stringify(claim)));
        },
    });
    return controls;
}
