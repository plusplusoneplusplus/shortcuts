/**
 * CoC Desktop's own text: native menus, dialogs, notifications and the small windows the main process draws.
 *
 * Every string a person reads comes from `locales/<language>.json`, in the dashboard's message format:
 * `tr('area.key', { name })`, where `count` picks the `_one` / `_other` form.
 *
 * The dashboard owns the language setting and sends the language it shows (desktop-language.ts), so it can change
 * while the app runs: read messages when a menu or dialog is built, never in a module constant.
 */
import {
    createMessageLookup, DEFAULT_LANGUAGE, fillMessage, type Language, type MessageKeyOf, type MessageVars,
} from '@plusplusoneplusplus/coc-shared/i18n';
import en from './locales/en.json';
import zhHans from './locales/zh-Hans.json';

export type MessageKey = MessageKeyOf<typeof en>;

const MESSAGES = { en, 'zh-Hans': zhHans };

let language: Language = DEFAULT_LANGUAGE;
let lookup = createMessageLookup(language, en, en);

export function desktopLanguage(): Language {
    return language;
}

export function setDesktopLanguage(next: Language): void {
    language = next;
    lookup = createMessageLookup(next, MESSAGES[next], en);
}

/** A project notification's body. The server writes its fixed texts in English; `serverText` holds the others by it. */
export function notificationBody(body: string): string {
    const prefix = 'Decision: ';
    const known = (text: string) => lookup(`serverText.${text}`) ?? text;
    return body.startsWith(prefix) ? known(prefix) + body.slice(prefix.length) : known(body);
}

export function tr(key: MessageKey, vars?: MessageVars): string {
    return fillMessage(lookup(key, vars?.count) ?? key, vars);
}
