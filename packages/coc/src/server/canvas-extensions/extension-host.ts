import { createRequire } from 'module';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { CanvasExtensionHost as NativeHost, storeOwner, type CanvasExtensionHostStartOptions } from '@plusplusoneplusplus/coc-native';
import type { OwnerToolScriptOutcome } from '../canvas/owner-tool-script-service';
import { createFrontExtensionChild } from './front-extension-host';
import type { CanvasToolResult } from './tools';

const bundledRequire = createRequire(__filename);

export interface CanvasExtensionHostOptions extends CanvasExtensionHostStartOptions<CanvasToolResult, OwnerToolScriptOutcome> {
    config: Pick<CLIConfig, 'canvasExtensions'>;
}

/** This internal module is read from the exact installed SDK, keeping its pin authoritative. */
function sdkProtocolVersion(): number {
    const sdkDirectory = path.dirname(bundledRequire.resolve('@github/copilot-sdk'));
    return bundledRequire(path.join(sdkDirectory, 'sdkProtocolVersion.js')).getSdkProtocolVersion();
}

export type CanvasExtensionHost = NativeHost;

/** Runs an installed extension with CoC's Copilot SDK. */
export const CanvasExtensionHost = {
    async start({ config, ...options }: CanvasExtensionHostOptions,
        startChild = storeOwner('canvas_extensions') === 'server' ? createFrontExtensionChild() : undefined): Promise<CanvasExtensionHost> {
        if (!config.canvasExtensions?.enabled) throw new Error('Canvas extensions are disabled');
        return NativeHost.start(options, {
            sdkResolverUrl: pathToFileURL(path.join(__dirname, 'coc-sdk-resolver.mjs')).href,
            protocolVersion: sdkProtocolVersion(),
        }, startChild);
    },
};
