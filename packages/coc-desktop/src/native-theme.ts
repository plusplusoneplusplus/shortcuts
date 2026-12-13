/**
 * Native theme follows the app theme.
 *
 * Chromium answers `prefers-color-scheme` from Electron's `nativeTheme`, so
 * extension canvas webviews (and any other guest page) follow the OS theme
 * unless the SPA tells the main process which theme the user picked. The
 * SPA sends its theme ('auto' maps to 'system') on load and on every change.
 */

import { ipcMain, nativeTheme } from 'electron';

export const SET_THEME_SOURCE_CHANNEL = 'coc-desktop:set-theme-source';

export type ThemeSource = 'system' | 'light' | 'dark';

/** Validates an IPC payload; anything else is ignored. */
export function toThemeSource(value: unknown): ThemeSource | null {
    return value === 'system' || value === 'light' || value === 'dark' ? value : null;
}

let ipcRegistered = false;

/** Register the theme-source IPC handler exactly once. */
export function registerNativeThemeIpc(): void {
    if (ipcRegistered) return;
    ipcRegistered = true;
    ipcMain.on(SET_THEME_SOURCE_CHANNEL, (_event, value: unknown) => {
        const source = toThemeSource(value);
        if (source && nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
    });
}
