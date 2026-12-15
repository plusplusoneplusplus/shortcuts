/**
 * Calls work item ops by their former REST shape, for tests written as
 * `request(method, path, body)` → `{ status, body }`.
 *
 * Work items are served only by WorkItemService, which calls the ops
 * directly. These tests check op behaviour (validation, status codes, stored
 * results), so this maps each path to its op, the scope to a
 * {@link WorkItemOpScope} (checkout from body or `?workspaceId=`), and op
 * errors to the status and `{ error, code, details }` body an APIError
 * carries. An op missing from `ops` answers 404.
 */
import { APIError } from '../../../src/server/errors';
import type { WorkItemOps, WorkItemOpScope } from '../../../src/server/work-items/work-item-ops';
import { bodyWorkspaceId } from '../../../src/server/work-items/work-item-scope';

export interface OpsResponse { status: number; body: any }

type Call = (ops: Partial<WorkItemOps>, scope: WorkItemOpScope, params: string[], query: Record<string, string>, body: any) => Promise<unknown> | undefined;

interface OpRoute {
    method: string;
    pattern: RegExp;
    /** The success status the REST route answered with. */
    status?: number;
    call: Call;
}

const id = (s: string) => `^/api/(workspaces|origins)/([^/]+)${s}$`;
const on = (method: string, tail: string, call: Call, status?: number): OpRoute => ({ method, pattern: new RegExp(id(tail)), call, status });
const originsOnly = (call: Call): Call => (ops, scope, params, query, body) => scope.kind === 'origins' ? call(ops, scope, params, query, body) : undefined;

/** Same order as the former route table: fixed segments before `:id`. */
const ROUTES: OpRoute[] = [
    on('POST', '/work-items/ai-draft', originsOnly((ops, s, _p, _q, b) => ops.draftNewItem?.(s, b))),
    on('POST', '/work-items/([^/]+)/ai-draft', originsOnly((ops, s, [w], _q, b) => ops.draftImprovement?.(s, w, b))),
    on('POST', '/work-items/([^/]+)/ai-draft/apply', originsOnly((ops, s, [w], _q, b) => ops.applyDraft?.(s, w, b))),
    on('GET', '/work-items/tree', (ops, s, _p, q) => ops.getWorkItemTree?.(s, q)),
    on('GET', '/work-items/sync/status', (ops, s, _p, q) => ops.getSyncStatus?.(s, q)),
    on('POST', '/work-items/import-from-github', (ops, s, _p, _q, b) => ops.importFromGitHub?.(s, b), 201),
    on('POST', '/work-items/import-from-azure-boards', (ops, s, _p, _q, b) => ops.importFromAzureBoards?.(s, b), 201),
    on('POST', '/work-items/([^/]+)/convert-to-github', (ops, s, [w]) => ops.convertToGitHub?.(s, w)),
    on('POST', '/work-items/([^/]+)/convert-to-local', (ops, s, [w]) => ops.convertToLocal?.(s, w)),
    on('GET', '/work-items', (ops, s, _p, q) => ops.listWorkItems?.(s, q)),
    on('GET', '/work-items/grouped', (ops, s, _p, q) => ops.listWorkItemsGrouped?.(s, q)),
    on('POST', '/work-items/from-chat', (ops, s, _p, _q, b) => s.kind === 'workspaces' ? ops.createFromChat?.(s.scopeId, b) : undefined, 201),
    on('POST', '/work-items', (ops, s, _p, _q, b) => ops.createWorkItem?.(s, b), 201),
    on('GET', '/work-items/([^/]+)', (ops, s, [w]) => ops.getWorkItem?.(s, w)),
    on('PATCH', '/work-items/([^/]+)', (ops, s, [w], _q, b) => ops.updateWorkItem?.(s, w, b)),
    on('POST', '/work-items/([^/]+)/request-changes', (ops, s, [w], _q, b) => ops.requestChanges?.(s, w, b)),
    on('DELETE', '/work-items/([^/]+)', (ops, s, [w]) => ops.deleteWorkItem?.(s, w), 204),
    on('PATCH', '/work-items/([^/]+)/pin', (ops, s, [w], _q, b) => ops.setPinned?.(s, w, b)),
    on('PATCH', '/work-items/([^/]+)/archive', (ops, s, [w], _q, b) => ops.setArchived?.(s, w, b)),
    on('GET', '/work-items/([^/]+)/plan', (ops, s, [w]) => ops.getPlan?.(s, w)),
    on('PUT', '/work-items/([^/]+)/plan', (ops, s, [w], _q, b) => ops.updatePlan?.(s, w, b)),
    on('GET', '/work-items/([^/]+)/plan/versions', (ops, s, [w]) => ops.listPlanVersions?.(s, w)),
    on('GET', '/work-items/([^/]+)/plan/versions/compare', (ops, s, [w], q) => ops.comparePlanVersions?.(s, w, q)),
    on('GET', '/work-items/([^/]+)/plan/versions/(\\d+)', (ops, s, [w, v]) => ops.getPlanVersion?.(s, w, parseInt(v, 10))),
    on('POST', '/work-items/([^/]+)/plan/versions/(\\d+)/restore', (ops, s, [w, v], _q, b) => ops.restorePlanVersion?.(s, w, parseInt(v, 10), b)),
    on('POST', '/work-items/([^/]+)/plan/refine', (ops, s, [w], _q, b) => ops.refinePlan?.(s, w, b)),
    on('POST', '/work-items/([^/]+)/execute', (ops, s, [w], _q, b) => ops.execute?.(s, w, b)),
    on('POST', '/work-items/([^/]+)/submit-pr', (ops, s, [w], _q, b) => ops.submitPr?.(s, w, b)),
    on('POST', '/work-items/([^/]+)/ai-review', (ops, s, [w], _q, b) => ops.aiReview?.(s, w, b)),
    on('POST', '/work-items/([^/]+)/resolve-comments', (ops, s, [w], _q, b) => ops.resolveComments?.(s, w, b)),
    on('GET', '/work-items/([^/]+)/changes', originsOnly((ops, s, [w]) => ops.listChanges?.(s, w))),
    on('POST', '/work-items/([^/]+)/changes', originsOnly((ops, s, [w], _q, b) => ops.createChange?.(s, w, b)), 201),
    on('PATCH', '/work-items/([^/]+)/changes/([^/]+)', originsOnly((ops, s, [w, c], _q, b) => ops.updateChange?.(s, w, c, b))),
    on('POST', '/work-item-chat-bindings/([^/]{1,512})/fresh', (ops, s, [w]) => ops.startFreshChat?.(s, w)),
    on('GET', '/work-item-chat-bindings', (ops, s) => ops.listChatBindings?.(s)),
    on('GET', '/work-item-chat-bindings/([^/]{1,512})', (ops, s, [w]) => ops.getChatBinding?.(s, w)),
    on('POST', '/work-item-chat-bindings', (ops, s, _p, _q, b) => ops.bindChat?.(s, b), 201),
    on('DELETE', '/work-item-chat-bindings/([^/]{1,512})', (ops, s, [w]) => ops.unbindChat?.(s, w), 204),
];

const json = (value: unknown) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

/** Runs `method path` against `ops` the way its REST route did. */
export async function callWorkItemOp(ops: Partial<WorkItemOps>, method: string, path: string, body?: unknown): Promise<OpsResponse> {
    const url = new URL(path, 'http://localhost');
    const query = Object.fromEntries(url.searchParams);
    const input = json(body) ?? {};
    for (const route of ROUTES) {
        if (route.method !== method) {continue;}
        const match = url.pathname.match(route.pattern);
        if (!match) {continue;}
        const [kind, scopeId, ...params] = match.slice(1).map(decodeURIComponent);
        const workspaceId = bodyWorkspaceId(input) ?? (query.workspaceId?.trim() || undefined);
        const scope: WorkItemOpScope = { kind: kind as WorkItemOpScope['kind'], scopeId, workspaceId };
        let pending: Promise<unknown> | undefined;
        try {
            pending = route.call(ops, scope, params, query, input);
            if (!pending) {continue;}
            const result = await pending;
            const status = route.status ?? 200;
            return { status, body: status === 204 ? '' : json(result ?? null) };
        } catch (error) {
            if (error instanceof APIError) {
                return {
                    status: error.statusCode,
                    body: {
                        error: error.message,
                        ...(error.code ? { code: error.code } : {}),
                        ...(error.details !== undefined ? { details: json(error.details) } : {}),
                    },
                };
            }
            return { status: 500, body: { error: 'Internal server error', code: 'INTERNAL_ERROR' } };
        }
    }
    return { status: 404, body: { error: 'Not found' } };
}

/** `request(method, path, body)` over `ops`. */
export function workItemOpsRequest(ops: Partial<WorkItemOps>) {
    return (method: string, path: string, body?: unknown) => callWorkItemOp(ops, method, path, body);
}
