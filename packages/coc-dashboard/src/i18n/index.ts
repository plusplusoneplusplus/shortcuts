/**
 * The dashboard's UI text. Every string a person reads comes from `locales/<language>/<area>.json`:
 *
 *   tr('admin.saveFailed')                 a message
 *   tr('git.filesChanged', { count })      with values; `count` picks the `_one` / `_other` form
 *   <Tr k="admin.embedHint" tags={{ … }}>  with elements inside the sentence (Tr.tsx)
 *
 * The language is fixed when the page loads, so module constants may hold messages too. Changing it reloads the page.
 */
import {
    createMessageLookup, fillMessage, resolveLanguage, type Language, type MessageKeyOf, type MessageVars,
} from '@plusplusoneplusplus/coc-shared/i18n';
import en from './locales/en';
import zhHans from './locales/zh-Hans';

export type MessageKey = MessageKeyOf<typeof en>;

const MESSAGES = { en, 'zh-Hans': zhHans };

/**
 * The device's languages, without tags `Intl` refuses. Headless Chromium with `LANG=C.UTF-8` reports `en-US@posix`,
 * and any `Intl` call given that tag throws, which left the whole page blank.
 */
function deviceLanguages(): readonly string[] {
    if (typeof window === 'undefined') return [];
    return (window.navigator.languages ?? []).filter(isLocaleTag);
}

function isLocaleTag(tag: string): boolean {
    try {
        return Intl.getCanonicalLocales(tag).length > 0;
    } catch {
        return false;
    }
}

function pageLanguage(): Language {
    if (typeof window === 'undefined') return 'en';
    const setting = (window as { __DASHBOARD_CONFIG__?: { language?: unknown } }).__DASHBOARD_CONFIG__?.language;
    return resolveLanguage(setting, deviceLanguages());
}

/** The language this page shows. */
export const language: Language = pageLanguage();
if (typeof document !== 'undefined') {
    document.documentElement.lang = language;
    // The desktop app's menus and dialogs follow the page.
    (window as { cocDesktop?: { setLanguage?: (language: Language) => void } }).cocDesktop?.setLanguage?.(language);
}

/** The locale for `Intl` and `toLocale…String`: the device's own region of the page's language when it has one. */
export const locale: string =
    deviceLanguages().find(tag => tag.split('-')[0] === language.split('-')[0]) ?? language;

export const lookupMessage = createMessageLookup(language, MESSAGES[language], en);

/** Fixed text the server sends in English. Other languages hold theirs in `serverText.json`, by the English text. */
export function serverText(text: string): string {
    return lookupMessage(`serverText.${text}`) ?? text;
}

/** A notification's body: fixed text, a "Decision: " question, or what the AI wrote. */
export function notificationBody(body: string): string {
    const prefix = 'Decision: ';
    return body.startsWith(prefix) ? serverText(prefix) + body.slice(prefix.length) : serverText(body);
}

export function tr(key: MessageKey, vars?: MessageVars): string {
    return fillMessage(lookupMessage(key, vars?.count) ?? key, vars);
}
