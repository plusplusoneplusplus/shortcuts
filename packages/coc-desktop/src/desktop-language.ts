/**
 * Native text follows the dashboard's language.
 *
 * The setting lives in the server's preferences, so the dashboard sends the language it shows each time a page loads.
 * The last one is kept in the desktop data directory for the text shown before that: the splash and the first menu.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, ipcMain } from 'electron';
import { LANGUAGES, resolveLanguage, type Language } from '@plusplusoneplusplus/coc-shared/i18n';
import { desktopLanguage, setDesktopLanguage } from './i18n';

export const SET_LANGUAGE_CHANNEL = 'coc-desktop:set-language';
export const LANGUAGE_FILENAME = 'desktop-language.json';

/** Validates an IPC payload or a stored value; anything else is ignored. */
export function toLanguage(value: unknown): Language | null {
    return LANGUAGES.find(({ id }) => id === value)?.id ?? null;
}

function readSavedLanguage(dataDir: string): Language | null {
    try {
        return toLanguage(JSON.parse(fs.readFileSync(path.join(dataDir, LANGUAGE_FILENAME), 'utf8'))?.language);
    } catch {
        return null;
    }
}

function saveLanguage(dataDir: string, language: Language): void {
    try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(path.join(dataDir, LANGUAGE_FILENAME), `${JSON.stringify({ language })}\n`);
    } catch (error) {
        console.warn('[coc-desktop] Could not save the language:', error);
    }
}

/** Start in the last language shown, else the device's, and call `onChange` when the dashboard reports another. */
export function setupDesktopLanguage(dataDir: string, onChange: () => void): void {
    const saved = readSavedLanguage(dataDir);
    setDesktopLanguage(saved ?? resolveLanguage('auto', app.getPreferredSystemLanguages()));
    let stored = saved;
    ipcMain.on(SET_LANGUAGE_CHANNEL, (_event, value: unknown) => {
        const language = toLanguage(value);
        if (!language) return;
        if (language !== stored) saveLanguage(dataDir, stored = language);
        if (language === desktopLanguage()) return;
        setDesktopLanguage(language);
        onChange();
    });
}
