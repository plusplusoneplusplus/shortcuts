/**
 * UI languages: which ones exist, how one is picked, and how a message is read.
 *
 * Messages use the i18next JSON format: `{{name}}` placeholders, and `_one` / `_other` key endings that are chosen
 * by the `count` variable. To add a language, add it here and give each app its message files.
 */

export const LANGUAGES = [
    { id: 'en', name: 'English' },
    { id: 'zh-Hans', name: '简体中文' },
] as const;

export type Language = typeof LANGUAGES[number]['id'];
/** What the user picked. 'auto' follows the device. */
export type LanguageSetting = 'auto' | Language;

export const DEFAULT_LANGUAGE: Language = 'en';
export const LANGUAGE_SETTINGS: readonly LanguageSetting[] = ['auto', ...LANGUAGES.map(l => l.id)];

export function isLanguageSetting(value: unknown): value is LanguageSetting {
    return LANGUAGE_SETTINGS.includes(value as LanguageSetting);
}

/**
 * The language to show: the picked one, else the first device language CoC has. Any Chinese locale reads as Simplified
 * Chinese, the only Chinese there is.
 */
export function resolveLanguage(setting: unknown, deviceLanguages: readonly string[]): Language {
    if (isLanguageSetting(setting) && setting !== 'auto') return setting;
    for (const tag of deviceLanguages) {
        const base = tag.toLowerCase().split(/[-_]/)[0];
        const match = LANGUAGES.find(l => l.id.split('-')[0] === base);
        if (match) return match.id;
    }
    return DEFAULT_LANGUAGE;
}

/** Messages by area, then by key within the area. */
export type Messages = Record<string, Record<string, string>>;
export type MessageVars = Record<string, string | number | bigint | boolean | null | undefined>;

/** 'chat.filesChanged' for each key, without plural endings. */
export type MessageKeyOf<M> = {
    [Area in keyof M & string]: `${Area}.${WithoutPlural<keyof M[Area] & string>}`;
}[keyof M & string];
type WithoutPlural<K extends string> = K extends `${infer Base}_one` | `${infer Base}_other` ? Base : K;

/** Reads a message in the picked language, or in `fallback` when it isn't translated. */
export type MessageLookup = (key: string, count?: unknown) => string | undefined;

export function createMessageLookup(language: Language, messages: Messages, fallback: Messages): MessageLookup {
    const sources = [
        { messages, plural: new Intl.PluralRules(language) },
        { messages: fallback, plural: new Intl.PluralRules(DEFAULT_LANGUAGE) },
    ];
    return (key, count) => {
        const dot = key.indexOf('.');
        const area = key.slice(0, dot);
        const name = key.slice(dot + 1);
        for (const source of sources) {
            const texts = source.messages[area];
            if (!texts) continue;
            const text = (typeof count === 'number' ? texts[`${name}_${source.plural.select(count)}`] : undefined)
                ?? texts[name] ?? texts[`${name}_other`];
            if (text !== undefined) return text;
        }
        return undefined;
    };
}

/** Puts `vars` into the message's `{{name}}` placeholders. */
export function fillMessage(message: string, vars?: MessageVars): string {
    if (!vars) return message;
    return message.replace(/\{\{(\w+)\}\}/g, (placeholder, name: string) => name in vars ? String(vars[name]) : placeholder);
}
