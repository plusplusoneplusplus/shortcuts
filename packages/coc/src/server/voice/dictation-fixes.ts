/**
 * Dictation fixes without AI (dictation-ai-fixes.ts adds the AI pass): cheap, general rules that clean up what the
 * speech engine heard, served over ServerService (TranscribeVoice, FixDictation,
 * RecordDictationFix) for the dashboard and the iOS app alike.
 *
 * - Terms: names and code-like words pulled from the text around the
 *   dictation (the chat so far, the draft). They go into whisper's prompt as
 *   a glossary and fix split or mis-cased words ("get hub" -> "GitHub").
 * - Learned fixes: when the user edits a dictated word before sending, the
 *   heard -> meant pair is counted; from the second time on it is applied.
 */

import * as fs from 'fs';
import * as path from 'path';

/** At most this many terms are kept from the context. */
export const MAX_DICTATION_TERMS = 60;
/** A learned fix is applied once the user made it this many times. */
export const LEARNED_FIX_MIN_COUNT = 2;
/** At most this many learned pairs are kept (least used dropped first). */
const MAX_LEARNED_FIXES = 500;
/** Longest heard or meant run, in words, that counts as one fix. */
const MAX_FIX_WORDS = 3;

const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'’._-]*[\p{L}\p{N}]|[\p{L}\p{N}]/gu;

/**
 * A word that speech engines tend to get wrong: mixed case inside
 * (GitHub, iOS), joined by - _ . (coc-ios, voice_ops, README.md), or letters
 * with digits (v3, gpt4).
 */
export function isCodeLikeTerm(word: string): boolean {
    if (word.length < 3) return false;
    if (/[\p{Ll}][\p{Lu}]/u.test(word)) return true;
    if (/^[\p{L}\p{N}]+([-_.][\p{L}\p{N}]+)+$/u.test(word) && /\p{L}/u.test(word)) return true;
    return /\p{L}/u.test(word) && /\p{N}/u.test(word);
}

/** A capitalised word in the middle of a sentence: a name (Yiheng, Kubernetes). */
function isNameAt(text: string, index: number, word: string): boolean {
    if (word.length < 3 || !/^\p{Lu}\p{Ll}+$/u.test(word)) return false;
    const before = text.slice(Math.max(0, index - 3), index);
    return /[\p{L}\p{N},;:)]\s+$/u.test(before);
}

/**
 * Names and code-like words in `context`, most frequent first. Trailing
 * punctuation is dropped; the casing seen most often wins.
 */
export function extractDictationTerms(context: string, max = MAX_DICTATION_TERMS): string[] {
    const seen = new Map<string, { count: number; first: number; forms: Map<string, number> }>();
    let order = 0;
    const text = context.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
    for (const m of text.matchAll(WORD_RE)) {
        const word = m[0].replace(/[._-]+$/, '');
        if (!isCodeLikeTerm(word) && !isNameAt(text, m.index ?? 0, word)) continue;
        if (/^\d/.test(word)) continue;
        const key = word.toLowerCase();
        const entry = seen.get(key) ?? { count: 0, first: order++, forms: new Map<string, number>() };
        entry.count++;
        entry.forms.set(word, (entry.forms.get(word) ?? 0) + 1);
        seen.set(key, entry);
    }
    return [...seen.values()]
        .sort((a, b) => b.count - a.count || a.first - b.first)
        .slice(0, max)
        .map(e => [...e.forms.entries()].sort((a, b) => b[1] - a[1])[0][0]);
}

/** A rough sound-alike key: "get hub" and "GitHub" both give "gtb". */
export function phoneticKey(text: string): string {
    let s = text.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!s) return '';
    // Silent letters: "write" sounds like "right", "know" like "no".
    s = s.replace(/^wr/, 'r').replace(/^kn/, 'n').replace(/gh(?=t|$)/g, '');
    s = s.replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/qu/g, 'kw').replace(/x/g, 'ks')
        .replace(/c(?=[eiy])/g, 's').replace(/[cq]/g, 'k').replace(/z/g, 's')
        .replace(/dg/g, 'j').replace(/tch/g, 'ch').replace(/wh/g, 'w');
    const first = s[0];
    const rest = s.slice(1).replace(/[aeiouyhw]/g, '');
    return (first + rest).replace(/(.)\1+/g, '$1');
}

export interface LearnedFix {
    heard: string;
    meant: string;
}

export interface DictationFixInput {
    terms?: readonly string[];
    fixes?: readonly LearnedFix[];
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole words only: not inside another word or identifier. */
export function wordPattern(phrase: string): RegExp {
    const body = phrase.trim().split(/\s+/).map(escapeRegExp).join('\\s+');
    return new RegExp(`(?<![\\p{L}\\p{N}_-])${body}(?![\\p{L}\\p{N}_-])`, 'giu');
}

/**
 * Apply learned fixes, then fix code-like terms the engine split into words
 * or cased differently. Nothing else is touched.
 */
export function applyDictationFixes(text: string, input: DictationFixInput): string {
    let out = text;
    for (const fix of input.fixes ?? []) {
        if (!fix.heard.trim() || !fix.meant.trim()) continue;
        out = out.replace(wordPattern(fix.heard), fix.meant);
    }
    const terms = (input.terms ?? []).filter(isCodeLikeTerm);
    if (terms.length === 0) return out;
    // A term spelled with other case ("github" -> "GitHub").
    for (const term of terms) {
        out = out.replace(wordPattern(term), (m) => (m === term ? m : term));
    }
    // A term heard as two or three words ("get hub" -> "GitHub").
    const letters = (w: string) => w.replace(/[^\p{L}\p{N}]/gu, '').length;
    const byKey = new Map<string, string>();
    for (const term of terms) {
        const key = phoneticKey(term);
        if (key.length >= 3 && term.replace(/[^\p{L}\p{N}]/gu, '').length >= 5 && !byKey.has(key)) byKey.set(key, term);
    }
    if (byKey.size === 0) return out;
    const tokens = [...out.matchAll(/[\p{L}\p{N}']+/gu)].map(m => ({ word: m[0], start: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
    const edits: Array<{ start: number; end: number; term: string }> = [];
    for (let i = 0; i < tokens.length; i++) {
        for (let n = 2; n <= MAX_FIX_WORDS; n++) {
            if (i + n > tokens.length) continue;
            const run = tokens.slice(i, i + n);
            // Only words separated by plain spaces, never across punctuation.
            if (run.some((t, k) => k > 0 && !/^ +$/.test(out.slice(run[k - 1].end, t.start)))) continue;
            const joined = run.map(t => t.word).join('');
            const term = byKey.get(phoneticKey(joined));
            // Sounds alike and about as long: "get hub" is GitHub, "the type script" is not TypeScript.
            if (!term || Math.abs(letters(joined) - letters(term)) > 2) continue;
            edits.push({ start: run[0].start, end: run[n - 1].end, term });
            i += n - 1;
            break;
        }
    }
    for (const e of edits.reverse()) out = out.slice(0, e.start) + e.term + out.slice(e.end);
    return out;
}

/** A word without the punctuation around it. */
const bare = (w: string) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/**
 * Word runs the user changed between what was dictated and what was sent:
 * each a replacement of 1-3 words by 1-3 words. Nothing when most of the
 * text was rewritten, since that is a new message, not a fix.
 */
export function diffDictationFixes(dictated: string, sent: string): LearnedFix[] {
    const a = dictated.trim().split(/\s+/).filter(Boolean);
    const b = sent.trim().split(/\s+/).filter(Boolean);
    if (a.length === 0 || b.length === 0) return [];
    const an = a.map(bare);
    const bn = b.map(bare);
    // Longest common subsequence on bare words (case counts: github -> GitHub is a fix).
    const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            dp[i][j] = an[i] === bn[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    if (dp[0][0] < a.length / 2) return [];
    const fixes: LearnedFix[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && an[i] === bn[j]) { i++; j++; continue; }
        const si = i;
        const sj = j;
        while ((i < a.length || j < b.length) && !(i < a.length && j < b.length && an[i] === bn[j])) {
            if (j >= b.length || (i < a.length && dp[i + 1][j] >= dp[i][j + 1])) i++;
            else j++;
        }
        const heard = an.slice(si, i).filter(Boolean).join(' ');
        const meant = bn.slice(sj, j).filter(Boolean).join(' ');
        if (!heard || !meant || heard === meant) continue;
        if (heard.split(' ').length > MAX_FIX_WORDS || meant.split(' ').length > MAX_FIX_WORDS) continue;
        // A case-only change counts for code-like words (GitHub), not sentence starts (The -> the).
        if (heard.toLowerCase() === meant.toLowerCase() && !meant.split(' ').some(isCodeLikeTerm)) continue;
        fixes.push({ heard, meant });
    }
    return fixes;
}

interface StoredFix extends LearnedFix {
    count: number;
    lastUsed: number;
}

/** Learned fixes on this machine, in <dataDir>/voice/dictation-fixes.json. */
export class DictationFixStore {
    private cache: StoredFix[] | null = null;

    constructor(private readonly file: string, private readonly now: () => number = Date.now) {}

    static forDataDir(dataDir: string): DictationFixStore {
        return new DictationFixStore(path.join(dataDir, 'voice', 'dictation-fixes.json'));
    }

    private load(): StoredFix[] {
        if (this.cache) return this.cache;
        try {
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { fixes?: StoredFix[] };
            this.cache = (raw.fixes ?? []).filter(f => typeof f.heard === 'string' && typeof f.meant === 'string');
        } catch {
            this.cache = [];
        }
        return this.cache;
    }

    /** Fixes made often enough to apply, longest heard phrase first. */
    active(): LearnedFix[] {
        return this.load()
            .filter(f => f.count >= LEARNED_FIX_MIN_COUNT)
            .sort((a, b) => b.heard.length - a.heard.length)
            .map(({ heard, meant }) => ({ heard, meant }));
    }

    /** Count the fixes between what was dictated and what was sent; returns them. */
    record(dictated: string, sent: string): LearnedFix[] {
        const found = diffDictationFixes(dictated, sent);
        if (found.length === 0) return found;
        const fixes = this.load();
        for (const fix of found) {
            const existing = fixes.find(f => f.heard.toLowerCase() === fix.heard.toLowerCase() && f.meant === fix.meant);
            if (existing) {
                existing.count++;
                existing.lastUsed = this.now();
            } else {
                fixes.push({ ...fix, count: 1, lastUsed: this.now() });
            }
        }
        fixes.sort((a, b) => b.lastUsed - a.lastUsed);
        fixes.splice(MAX_LEARNED_FIXES);
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify({ fixes }, null, 2));
        return found;
    }
}

/** Whisper's prompt: a short glossary of the terms, then the text before the clip. */
export function whisperPromptWithTerms(terms: readonly string[], prompt: string | undefined): string | undefined {
    const glossary = terms.length ? `Glossary: ${terms.join(', ')}.` : '';
    const joined = [glossary, prompt ?? ''].filter(Boolean).join(' ');
    return joined || undefined;
}
