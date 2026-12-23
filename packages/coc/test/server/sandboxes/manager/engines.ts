/** Both sandbox managers, so that one suite says what each must do. */
import { openSandboxEngine } from '@plusplusoneplusplus/coc-native';
import { NativeSandboxManager, sandboxEngineHost } from '../../../../src/server/sandboxes/native-sandbox-manager';
import { SandboxManager, type SandboxEngine, type SandboxManagerOptions } from '../../../../src/server/sandboxes/sandbox-manager';

type OpenManager = (options: SandboxManagerOptions) => SandboxEngine;

const openNative: OpenManager = options => {
    const manager: SandboxEngine = new NativeSandboxManager(options, openSandboxEngine(options.dataDir, {
        ...sandboxEngineHost(options),
        // Through the manager, so that a test can make one Git command fail.
        git: (...args: Parameters<SandboxEngine['git']>) => manager.git(...args),
    }));
    return manager;
};

export const ENGINES: Array<[name: 'node' | 'rust', open: OpenManager]> = [
    ['node', options => new SandboxManager(options)],
    ['rust', openNative],
];
