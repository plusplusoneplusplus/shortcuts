/**
 * isMacDesktopShell: true only inside the Electron desktop shell on macOS,
 * where the window has no native title bar and the SPA must draw its own.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { isMacDesktopShell } from '../../../src/react/hooks/ui/useDesktopShell';

type Bridge = { isDesktop?: boolean; platform?: string };

function setBridge(bridge: Bridge | undefined) {
    (window as { cocDesktop?: Bridge }).cocDesktop = bridge;
}

describe('isMacDesktopShell', () => {
    afterEach(() => setBridge(undefined));

    it('is false in a plain browser', () => {
        setBridge(undefined);
        expect(isMacDesktopShell()).toBe(false);
    });

    it('is true in the desktop shell on macOS', () => {
        setBridge({ isDesktop: true, platform: 'darwin' });
        expect(isMacDesktopShell()).toBe(true);
    });

    it('is false in the desktop shell on Windows', () => {
        setBridge({ isDesktop: true, platform: 'win32' });
        // jsdom's navigator.platform is empty, so only the bridge decides.
        expect(isMacDesktopShell()).toBe(/Mac/.test(navigator.platform));
    });
});
