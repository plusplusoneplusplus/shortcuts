/**
 * Unit tests for the admin settings search helpers and the AdminRow filter.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
    AdminSearchSection,
    AdminSettingsSearchProvider,
    highlightSettingsTerms,
    matchesSettingsTerms,
    nodeText,
    parseSettingsQuery,
} from '../../src/react/admin/adminSettingsSearch';
import { AdminRow } from '../../src/react/admin/adminControls';
import { Tr } from '../../src/i18n/Tr';

describe('parseSettingsQuery', () => {
    it('lower-cases and splits on whitespace, dropping blanks', () => {
        expect(parseSettingsQuery('  Chat   PAD ')).toEqual(['chat', 'pad']);
        expect(parseSettingsQuery('   ')).toEqual([]);
    });
});

describe('nodeText', () => {
    it('flattens strings, numbers, arrays and element children', () => {
        expect(nodeText(<>Enable <b>Dreams</b> {2}</>)).toBe('Enable  Dreams   2');
        expect(nodeText(null)).toBe('');
        expect(nodeText(false)).toBe('');
    });
});

describe('matchesSettingsTerms', () => {
    it('requires every term, case-insensitively', () => {
        expect(matchesSettingsTerms('Voice dictation in the Chat composer', ['chat', 'voice'])).toBe(true);
        expect(matchesSettingsTerms('Voice dictation', ['chat', 'voice'])).toBe(false);
        expect(matchesSettingsTerms('anything', [])).toBe(true);
    });

    it('matches only at the start of a word', () => {
        expect(matchesSettingsTerms('Listening on port', ['port'])).toBe(true);
        expect(matchesSettingsTerms('Copilot one-shot transport', ['port'])).toBe(false);
        expect(matchesSettingsTerms('Show the support link', ['port'])).toBe(false);
        expect(matchesSettingsTerms('report_intent badge', ['intent'])).toBe(true);
        expect(matchesSettingsTerms('127.0.0.1:4000', ['4000'])).toBe(true);
        expect(matchesSettingsTerms('Server (Listening on) port', ['server', 'port'])).toBe(true);
        expect(matchesSettingsTerms('Ünicode Übersicht', ['über'])).toBe(true);
    });
});

describe('highlightSettingsTerms', () => {
    it('wraps every match in a plain string and leaves other nodes alone', () => {
        render(<p data-testid="p">{highlightSettingsTerms('Chat pad for each chat (a.b)', ['chat', 'a.b'])}</p>);
        const marks = Array.from(screen.getByTestId('p').querySelectorAll('mark')).map(m => m.textContent);
        expect(marks).toEqual(['Chat', 'chat', 'a.b']);
        expect(screen.getByTestId('p').textContent).toBe('Chat pad for each chat (a.b)');
        const element = <span>x</span>;
        expect(highlightSettingsTerms(element, ['x'])).toBe(element);
        expect(highlightSettingsTerms('no match', ['zzz'])).toBe('no match');
        // Mid-word text is not highlighted.
        expect(highlightSettingsTerms('Transport support', ['port'])).toBe('Transport support');
    });
});

describe('AdminRow in settings search', () => {
    const rows = (
        <>
            <AdminRow name="Model" hint="AI model identifier" data-testid="row-model"><span /></AdminRow>
            <AdminRow name="Timeout" hint="Per-task limit" keywords="timeout seconds" data-testid="row-timeout"><span /></AdminRow>
        </>
    );

    it('renders every row outside search', () => {
        render(rows);
        expect(screen.getByTestId('row-model')).toBeTruthy();
        expect(screen.getByTestId('row-timeout')).toBeTruthy();
    });

    it('hides rows whose name, hint, keywords and section label miss a term', () => {
        render(<AdminSettingsSearchProvider query="seconds">{rows}</AdminSettingsSearchProvider>);
        expect(screen.queryByTestId('row-model')).toBeNull();
        expect(screen.getByTestId('row-timeout')).toBeTruthy();
    });

    it('matches the enclosing section label', () => {
        render(
            <AdminSettingsSearchProvider query="execution model">
                <AdminSearchSection label="Settings › AI & Execution">{rows}</AdminSearchSection>
            </AdminSettingsSearchProvider>,
        );
        expect(screen.getByTestId('row-model')).toBeTruthy();
        expect(screen.queryByTestId('row-timeout')).toBeNull();
        expect(screen.getByText('Settings › AI & Execution')).toBeTruthy();
        expect(screen.getByTestId('row-model').querySelector('mark')?.textContent).toBe('Model');
    });
});

describe('translated settings', () => {
    it('finds a Chinese term inside a longer word, and an English one only at a word start', () => {
        expect(matchesSettingsTerms('为其他服务器托管沙盒', ['沙盒'])).toBe(true);
        expect(matchesSettingsTerms('support', ['port'])).toBe(false);
    });

    it('reads the text of a message element', () => {
        expect(nodeText(<Tr k="admin.locationLocation" vars={{ location: '/tmp' }} tags={{ code: <code /> }} />)).toBe('Location: /tmp');
    });
});
