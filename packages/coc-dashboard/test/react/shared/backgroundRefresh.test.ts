import { afterEach, describe, expect, it, vi } from 'vitest';
import { backgroundRefreshPaused } from '../../../src/react/shared/backgroundRefresh';

describe('backgroundRefreshPaused', () => {
    afterEach(() => {
        window.location.hash = '';
        vi.restoreAllMocks();
    });

    it('runs on a visible page with no overlay', () => {
        window.location.hash = '#repos/group-a/project';
        expect(backgroundRefreshPaused()).toBe(false);
    });

    it('pauses while the Admin dialog or one of its tool views is open', () => {
        for (const hash of ['#admin', '#admin/data', '#logs', '#servers']) {
            window.location.hash = hash;
            expect(backgroundRefreshPaused()).toBe(true);
        }
    });

    it('pauses on a hidden page', () => {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        expect(backgroundRefreshPaused()).toBe(true);
    });
});
