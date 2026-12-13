import { describe, it, expect, vi, beforeEach } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => void>();
const nativeTheme = { themeSource: 'system' as string };

vi.mock('electron', () => ({
    ipcMain: { on: (channel: string, listener: (...args: unknown[]) => void) => handlers.set(channel, listener) },
    nativeTheme,
}));

describe('native theme IPC', () => {
    beforeEach(() => { handlers.clear(); nativeTheme.themeSource = 'system'; vi.resetModules(); });

    it('sets nativeTheme.themeSource from the SPA theme', async () => {
        const { registerNativeThemeIpc, SET_THEME_SOURCE_CHANNEL } = await import('../src/native-theme');
        registerNativeThemeIpc();
        const handler = handlers.get(SET_THEME_SOURCE_CHANNEL)!;
        handler({}, 'light');
        expect(nativeTheme.themeSource).toBe('light');
        handler({}, 'dark');
        expect(nativeTheme.themeSource).toBe('dark');
        handler({}, 'system');
        expect(nativeTheme.themeSource).toBe('system');
    });

    it('ignores invalid payloads', async () => {
        const { registerNativeThemeIpc, SET_THEME_SOURCE_CHANNEL } = await import('../src/native-theme');
        registerNativeThemeIpc();
        handlers.get(SET_THEME_SOURCE_CHANNEL)!({}, 'purple');
        handlers.get(SET_THEME_SOURCE_CHANNEL)!({}, { theme: 'dark' });
        expect(nativeTheme.themeSource).toBe('system');
    });

    it('toThemeSource accepts only system/light/dark', async () => {
        const { toThemeSource } = await import('../src/native-theme');
        expect(toThemeSource('light')).toBe('light');
        expect(toThemeSource('auto')).toBeNull();
        expect(toThemeSource(undefined)).toBeNull();
    });
});
