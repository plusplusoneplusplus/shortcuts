/**
 * CoC's LLM-tool bridge server, run natively (`rust/core/src/mcp_bridge`):
 * the loopback MCP endpoint (Streamable HTTP `/mcp`, plus `/list` and `/call`
 * for the stdio bridge child) agents use to reach CoC's own tools.
 *
 * The tools stay in JavaScript. A registration hands the server one host
 * function; the server calls it to list the tools or run one.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeCocToolBridgeRegistration = Bindings.NativeCocToolBridgeRegistration;

/** The slice of the addon this capability needs. */
export interface NativeCocToolBridgeAddon {
    NativeCocToolBridge: typeof Bindings.NativeCocToolBridge;
    runCocToolStdioBridge: typeof Bindings.runCocToolStdioBridge;
}

function isCocToolBridgeAddon(addon: unknown): addon is NativeCocToolBridgeAddon {
    const candidate = addon as Partial<NativeCocToolBridgeAddon> | null;
    return typeof candidate?.NativeCocToolBridge === 'function'
        && typeof candidate.NativeCocToolBridge.prototype?.register === 'function'
        && typeof candidate.runCocToolStdioBridge === 'function';
}

let cached: NativeCocToolBridgeAddon | undefined;

/** Required tool bridge capability; a missing or stale addon is a hard error. */
export function loadNativeCocToolBridge(): NativeCocToolBridgeAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCocToolBridgeAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the CoC tool bridge capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** What the server asks a registered tool runtime. */
export type CocToolBridgeRequest =
    | { op: 'list' }
    | { op: 'call'; name: string; arguments: unknown };

/** A registered turn's tool runtime: `{tools}` for list, a tool result for call. */
export type CocToolBridgeHost = (request: CocToolBridgeRequest) => unknown;

/** One native bridge server. */
export class NativeCocToolBridgeServer {
    private readonly native: Bindings.NativeCocToolBridge;

    /** @param heartbeatMs SSE keep-alive interval while a `/mcp` tool call is pending. */
    constructor(heartbeatMs?: number) {
        this.native = new (loadNativeCocToolBridge().NativeCocToolBridge)(heartbeatMs);
    }

    get activeCount(): number {
        return this.native.activeCount;
    }

    get endpoint(): string | null {
        return this.native.endpoint;
    }

    /** Register a host; the server starts with the first one. */
    register(host: CocToolBridgeHost): Promise<NativeCocToolBridgeRegistration> {
        return this.native.register(async (text) => {
            const request = JSON.parse(text) as CocToolBridgeRequest;
            return JSON.stringify((await host(request)) ?? null);
        });
    }

    /** Remove a registration; the last one stops the server. */
    unregister(token: string): boolean {
        return this.native.unregister(token);
    }

    /** Drop every registration and stop the server. */
    closeAll(): void {
        this.native.closeAll();
    }
}

/**
 * Runs this process as the stdio bridge child: MCP on stdin and stdout, tools
 * on the server at `endpoint` (`rust/core/src/mcp_bridge/stdio.rs`). Resolves
 * once stdin ended and every message is answered.
 */
export function runCocToolStdioBridge(endpoint: string, token: string): Promise<void> {
    return loadNativeCocToolBridge().runCocToolStdioBridge(endpoint, token);
}
