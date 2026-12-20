/**
 * The coc copy of `hostRepoPath` has to agree with forge's classifier, since
 * that is the code every fixture path in the git suites is read by.
 *
 * See `packages/forge/test/helpers/host-repo-path.test.ts` for why this matters:
 * a POSIX absolute path on win32 means WSL, so a suite hardcoding `/repo` takes
 * a different branch on the Windows runners than it does anywhere else.
 */

import { describe, expect, it } from 'vitest';
import { resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-native';
import { hostRepoPath } from './host-repo-path';

describe('hostRepoPath', () => {
    it('is read as a host path on the real platform', () => {
        expect(resolveWorkspaceExecutionContext(hostRepoPath('repo')).kind).toBe('windows');
    });

    it.runIf(process.platform === 'win32')('is not what a hardcoded POSIX path gives you on win32', () => {
        expect(resolveWorkspaceExecutionContext('/repo').kind).toBe('wsl');
        expect(resolveWorkspaceExecutionContext(hostRepoPath('repo')).kind).toBe('windows');
    });
});
