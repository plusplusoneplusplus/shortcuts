/**
 * The git barrel's export surface: the sync `execGit` (deleted in AC-08) must
 * not come back, and the git runner now lives in coc-native.
 */

import { describe, it, expect } from 'vitest';
import * as gitModule from '../../src/git';

describe('git barrel', () => {
    it('does not export a sync execGit', () => {
        // Native git is async-only. A sync export would mean some caller is
        // spawning git on the event-loop thread again.
        expect('execGit' in gitModule).toBe(false);
    });

    it('leaves the git runner to coc-native', () => {
        expect('execGitAsync' in gitModule).toBe(false);
    });
});
