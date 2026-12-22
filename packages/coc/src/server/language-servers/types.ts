/**
 * Types the language-server host shares between its modules. Definitions and
 * their validation types live with the native definition logic in
 * `@plusplusoneplusplus/coc-native` (`LanguageServerDefinition`).
 */

/**
 * A document a session opens on its own behalf to load a project, so a
 * project-scoped server can answer workspace queries with nothing else open.
 * See `prime-document.ts`.
 */
export interface LanguageServerPrimeDocument {
    /** Host `file://` URI, in the same form the bridge sends. */
    uri: string;
    languageId: string;
    text: string;
}
