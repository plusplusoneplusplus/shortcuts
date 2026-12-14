/**
 * Thin composition entry point for administrative HTTP routes. Route logic
 * lives in per-domain modules; this file wires them together and preserves the
 * original public export surface for backward compatibility.
 *
 * Settings (the config file) are SettingService over /rpc.
 *
 * Domains:
 *   - data      → admin-data-ops.ts (stats / wipe / restart, AdminService)
 *                 + admin-data-routes.ts (export / import file transfers)
 *   - prompts   → admin-prompt-routes.ts (+ admin-prompt-catalog.ts)
 *   - providers → admin-provider-routes.ts
 *   - browser   → admin-browser-routes.ts (always-allowed sites)
 */

import type { Route } from '../types';
import { registerBrowserRoutes } from './admin-browser-routes';
import { createAdminDataOps, type AdminDataOps } from './admin-data-ops';
import { registerDataRoutes } from './admin-data-routes';
import { registerProviderRoutes } from './admin-provider-routes';
import type { AdminRouteOptions } from './admin-route-types';

// ============================================================================
// Backward-compatible re-exports
// ============================================================================

export type { AdminConfigFunctions, AdminRouteOptions } from './admin-route-types';
export type { AdminDataOps, AdminDataStats } from './admin-data-ops';
export type { BuiltInPrompt } from './admin-prompt-catalog';
export { getBuiltInPrompts } from './admin-prompt-catalog';
export {
    generateImportToken,
    importTokenManager,
    resetImportToken,
    TOKEN_EXPIRY_MS,
    TokenManager,
    validateImportToken,
} from './token-manager';

// ============================================================================
// Route Registration
// ============================================================================

/**
 * Mutates the `routes` array in-place by composing per-domain route modules,
 * and returns the data ops AdminService serves.
 */
export function registerAdminRoutes(routes: Route[], options: AdminRouteOptions): AdminDataOps {
    const ops = createAdminDataOps(options);
    registerDataRoutes(routes, options, ops);
    registerProviderRoutes(routes, options);
    registerBrowserRoutes(routes, options);
    return ops;
}
