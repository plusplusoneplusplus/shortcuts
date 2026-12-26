/** The sandbox manager on the engine of coc-server, run in this process. */
import { openSandboxEngine } from '@plusplusoneplusplus/coc-native';
import { SandboxManager, sandboxEngineHost, type SandboxGitRunner, type SandboxManagerOptions } from '../../../../src/server/sandboxes/sandbox-manager';

export function openManager(options: SandboxManagerOptions): SandboxManager {
    const manager: SandboxManager = new SandboxManager(options, openSandboxEngine(options.dataDir, {
        ...sandboxEngineHost(options),
        // Through the manager, so that a test can make one Git command fail.
        git: (...args: Parameters<SandboxGitRunner>) => manager.git(...args),
    }));
    return manager;
}
