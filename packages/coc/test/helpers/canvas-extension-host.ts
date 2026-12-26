/** One running extension without coc-server's registry, as coc-server starts it. */
import { CanvasExtensionHost as NativeHost, type CanvasExtensionHostStartOptions } from '@plusplusoneplusplus/coc-native';
import type { OwnerToolScriptOutcome } from '../../src/server/canvas/owner-tool-script-service';
import { canvasExtensionSdk } from '../../src/server/canvas-extensions/front-canvas-extensions';
import type { CanvasToolResult } from '../../src/server/canvas-extensions/tools';

export type CanvasExtensionHostOptions = CanvasExtensionHostStartOptions<CanvasToolResult, OwnerToolScriptOutcome>;
export type CanvasExtensionHost = NativeHost;

/** Runs an extension with CoC's copy of the Copilot SDK. */
export const CanvasExtensionHost = {
    start: (options: CanvasExtensionHostOptions): Promise<CanvasExtensionHost> => NativeHost.start(options, canvasExtensionSdk()),
};
