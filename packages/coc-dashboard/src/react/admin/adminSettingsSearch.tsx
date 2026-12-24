/**
 * Admin settings search — the filter behind the sidebar "Search settings" box.
 *
 * Search mode renders every settings section at once inside `AdminSettingsSearchProvider`; each `AdminRow` reads the
 * query from context and hides itself unless every search term starts a word in its name, hint, keywords or section
 * label. Matching rows stay the real, editable controls of their card, so saving works exactly as on the section's
 * own page. Cards, groups and sections left without a visible row are hidden by CSS (`.ar-search-results …
 * :not(:has(.ar-row))`).
 */
import { createContext, isValidElement, useContext, useMemo, type ReactNode } from 'react';
import { messageText, Tr, type TrProps } from '../../i18n/Tr';

interface SettingsSearchState {
    /** Lower-cased search terms; empty when search is off. */
    terms: readonly string[];
    /** Label of the enclosing search section (e.g. "Chat"). */
    sectionText: string;
}

const SettingsSearchContext = createContext<SettingsSearchState>({ terms: [], sectionText: '' });

export function useAdminSettingsSearch(): SettingsSearchState {
    return useContext(SettingsSearchContext);
}

/** Split a raw query into lower-cased, whitespace-separated terms. */
export function parseSettingsQuery(query: string): string[] {
    return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Plain text of a React node (strings, numbers, arrays and element children). */
export function nodeText(node: ReactNode): string {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(nodeText).join(' ');
    if (isValidElement(node) && node.type === Tr) return messageText(node.props as TrProps);
    if (isValidElement(node)) return nodeText((node.props as { children?: ReactNode }).children);
    return '';
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A term matches only at the start of a word, so "port" finds "Port" but not "support" or "transport".
 * Chinese has no spaces between words, so a Chinese term matches anywhere.
 */
function wordStart(term: string): string {
    if (/^\p{Script=Han}/u.test(term)) return escapeRegExp(term);
    return `(?<![\\p{L}\\p{N}])${escapeRegExp(term)}`;
}

/**
 * True when every term (case-insensitive) starts a word in `text`, so "port" matches "Server port" but not
 * "report_intent".
 */
export function matchesSettingsTerms(text: string, terms: readonly string[]): boolean {
    return terms.every(term => new RegExp(wordStart(term), 'iu').test(text));
}

/** Wrap search-term matches in a plain-string node with <mark>; other nodes pass through. */
export function highlightSettingsTerms(node: ReactNode, terms: readonly string[]): ReactNode {
    if (typeof node !== 'string' || terms.length === 0) return node;
    const pattern = new RegExp(`(${terms.map(wordStart).join('|')})`, 'giu');
    const parts = node.split(pattern);
    if (parts.length === 1) return node;
    return parts.map((part, index) => (index % 2 === 1
        ? <mark key={index} className="ar-search-mark">{part}</mark>
        : part));
}

export function AdminSettingsSearchProvider({ query, children }: { query: string; children: ReactNode }) {
    const value = useMemo(() => ({ terms: parseSettingsQuery(query), sectionText: '' }), [query]);
    return <SettingsSearchContext.Provider value={value}>{children}</SettingsSearchContext.Provider>;
}

/** One labelled block of search results (e.g. "Chat"). */
export function AdminSearchSection({ label, children, 'data-testid': dataTestId }: {
    label: string;
    children: ReactNode;
    'data-testid'?: string;
}) {
    const parent = useAdminSettingsSearch();
    const value = useMemo(() => ({ terms: parent.terms, sectionText: label }), [parent.terms, label]);
    return (
        <SettingsSearchContext.Provider value={value}>
            <div className="ar-search-section" data-testid={dataTestId}>
                <div className="ar-search-section-label">{label}</div>
                {children}
            </div>
        </SettingsSearchContext.Provider>
    );
}
