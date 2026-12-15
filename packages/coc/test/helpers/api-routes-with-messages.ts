/**
 * `registerApiRoutes` for router-level suites that still post the old
 * `/api/processes/:id/message` and `/note` wire. Production keeps those
 * handlers in a private table that only ChatService runs (SendMessage,
 * UpdateChat mask "note"); here they land on the suite's own route list so
 * the handler logic stays covered unchanged.
 */

import { registerApiRoutes } from '../../src/server/core/api-handler';

export function registerApiTestRoutes(...args: Parameters<typeof registerApiRoutes>): void {
    const full = [...args] as Parameters<typeof registerApiRoutes>;
    if (full[13] === undefined) {full[13] = full[0];}
    registerApiRoutes(...full);
}
