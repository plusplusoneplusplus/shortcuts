/**
 * "Open in new window" for a project (the project ⋯ menu), like the Claude app.
 *
 * In the desktop app the SPA asks for a full app window by opening the
 * project's URL under {@link APP_WINDOW_NAME}; the desktop's window-open
 * handler answers that name with a new CoC window (see `isNewAppWindowOpen`
 * in packages/coc-desktop/src/lifecycle.ts). In a browser it opens a new tab.
 */

import { isDesktopShell } from '../../hooks/ui/useDesktopShell';
import { projectHash } from './projectsModel';

/** Keep in sync with `APP_WINDOW_FRAME_NAME` in coc-desktop's lifecycle.ts. */
export const APP_WINDOW_NAME = 'coc-app-window';

/** The project's absolute URL on this SPA (pure, for tests). */
export function projectWindowUrl(location: Pick<Location, 'origin' | 'pathname' | 'search'>, selectionId: string): string {
    return `${location.origin}${location.pathname}${location.search}${projectHash(selectionId)}`;
}

/** The `window.open` target and features: a full app window on desktop, a new tab in a browser. */
export function newWindowTarget(desktop: boolean): { name: string; features?: string } {
    return desktop ? { name: APP_WINDOW_NAME } : { name: '_blank', features: 'noopener' };
}

export function openProjectInNewWindow(selectionId: string): void {
    const { name, features } = newWindowTarget(isDesktopShell());
    window.open(projectWindowUrl(window.location, selectionId), name, features);
}
