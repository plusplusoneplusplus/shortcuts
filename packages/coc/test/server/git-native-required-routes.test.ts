/**
 * The clone route puts the failure text in front of the user at 500, so a
 * missing or too old addon answers with the message naming the rebuild.
 */

import { expect, it, vi } from 'vitest';
import { NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<Record<string, unknown>>(),
    execGitAsync: vi.fn(),
}));

import { execGitAsync } from '@plusplusoneplusplus/coc-native';
import { cloneRepository } from '../../src/server/git/git-clone';

const REBUILD = 'npm run build:native -w packages/coc-native';

it('cloneRepository carries the words to the caller, which shows them at 500', async () => {
    vi.mocked(execGitAsync).mockRejectedValue(new NativeAddonLoadError(
        `coc-native.node is missing the git capability — rebuild it with \`${REBUILD}\`.`,
    ));
    await expect(cloneRepository(['clone', 'https://x/y.git'], '/parent')).rejects.toThrow(REBUILD);
});
