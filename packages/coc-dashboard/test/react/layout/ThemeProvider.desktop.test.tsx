import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render } from '@testing-library/react';

vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({
        preferences: {
            getGlobal: () => Promise.reject(new Error('offline')),
            patchGlobal: () => Promise.resolve(),
        },
    }),
}));

import { ThemeProvider, useTheme, syncDesktopThemeSource } from '../../../src/react/layout/ThemeProvider';

describe('ThemeProvider desktop theme source', () => {
    const setThemeSource = vi.fn();
    beforeEach(() => {
        setThemeSource.mockClear();
        localStorage.clear();
        (window as any).cocDesktop = { setThemeSource };
        window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as any;
    });
    afterEach(() => { delete (window as any).cocDesktop; });

    it('reports the shown theme to the desktop app, Auto as system', async () => {
        let select: (theme: 'auto' | 'dark' | 'light') => void = () => {};
        function Probe() { select = useTheme().selectTheme; return null; }
        render(<ThemeProvider><Probe /></ThemeProvider>);
        expect(setThemeSource).toHaveBeenLastCalledWith('system');
        await act(async () => select('light'));
        expect(setThemeSource).toHaveBeenLastCalledWith('light');
        await act(async () => select('dark'));
        expect(setThemeSource).toHaveBeenLastCalledWith('dark');
    });

    it('is a no-op outside the desktop app', () => {
        delete (window as any).cocDesktop;
        expect(() => syncDesktopThemeSource('light')).not.toThrow();
    });
});
