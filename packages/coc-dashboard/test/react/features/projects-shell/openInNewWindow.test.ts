import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_WINDOW_NAME, newWindowTarget, openProjectInNewWindow, projectWindowUrl } from '../../../../src/react/features/projects-shell/openInNewWindow';

describe('openInNewWindow', () => {
    afterEach(() => {
        delete (window as { cocDesktop?: unknown }).cocDesktop;
        vi.restoreAllMocks();
    });

    it('builds the project URL on this SPA', () => {
        expect(projectWindowUrl({ origin: 'http://127.0.0.1:4000', pathname: '/', search: '?x=1' }, 'group-coc'))
            .toBe('http://127.0.0.1:4000/?x=1#repos/group-coc/project');
    });

    it('asks the desktop for an app window, and a browser for a new tab', () => {
        expect(newWindowTarget(true)).toEqual({ name: APP_WINDOW_NAME });
        expect(newWindowTarget(false)).toEqual({ name: '_blank', features: 'noopener' });
    });

    it('opens the project with the right target', () => {
        const open = vi.spyOn(window, 'open').mockReturnValue(null);
        openProjectInNewWindow('group-a');
        expect(open).toHaveBeenLastCalledWith(expect.stringMatching(/#repos\/group-a\/project$/), '_blank', 'noopener');
        (window as { cocDesktop?: unknown }).cocDesktop = { isDesktop: true };
        openProjectInNewWindow('group-a');
        expect(open).toHaveBeenLastCalledWith(expect.stringMatching(/#repos\/group-a\/project$/), APP_WINDOW_NAME, undefined);
    });
});
