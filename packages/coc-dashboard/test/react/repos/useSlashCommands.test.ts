/**
 * Tests for useSlashCommands hook — slash-command autocomplete state management.
 *
 * Covers selectSkill with/without RichTextInput ref, handleKeyDown type
 * compatibility, and handleInputChange menu control.
 */

import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSlashCommands } from '../../../src/react/features/chat/hooks/useSlashCommands';
import type { SkillItem } from '../../../src/react/features/chat/SlashCommandMenu';
import type { RichTextInputHandle } from '../../../src/react/shared/RichTextInput';

const skills: SkillItem[] = [
    { name: 'impl', description: 'Implement code changes with tests' },
    { name: 'draft', description: 'Draft a UX specification' },
    { name: 'go-deep', description: 'Advanced research and verification' },
];

const skillsWithMeta: SkillItem[] = [
    ...skills,
    { name: 'cron', description: 'Run a prompt on a recurring interval', args: '[interval] <prompt>' },
    { name: 'model', description: 'Switch AI model' },
    { name: 'delegate', description: 'Delegate a task to a new conversation', args: '[provider] <task>' },
    { name: 'canvas', description: 'Create or update a canvas', args: '<what to create>' },
];

const ALL_FEATURES = { cronEnabled: true, canvasEnabled: true };

/** Trigger the menu by simulating typing "/im" at position 3 */
function openMenu(result: ReturnType<typeof useSlashCommands>) {
    act(() => {
        result.handleInputChange('/im', 3);
    });
}

describe('useSlashCommands', () => {
    // T1: selectSkill with no ref calls setText with the replacement string
    it('selectSkill with no ref calls setText', () => {
        const { result } = renderHook(() => useSlashCommands(skills));
        const setText = vi.fn();

        // Open the menu so slashStartRef is set
        openMenu(result.current);

        act(() => {
            result.current.selectSkill('impl', '/im', setText);
        });

        expect(setText).toHaveBeenCalledWith('/impl ');
    });

    // T2: selectSkill with a ref calls both ref.current.setValue AND setText (with cursor position)
    it('selectSkill with a ref calls ref.current.setValue and setText', () => {
        const { result } = renderHook(() => useSlashCommands(skills));
        const setText = vi.fn();
        const ref: React.RefObject<RichTextInputHandle> = {
            current: {
                setValue: vi.fn(),
                getValue: vi.fn(() => ''),
                focus: vi.fn(),
            },
        };

        openMenu(result.current);

        act(() => {
            result.current.selectSkill('impl', '/im', setText, ref);
        });

        // cursor = start(0) + 1('/') + name.length(4) + 1(' ') = 6
        expect(ref.current!.setValue).toHaveBeenCalledWith('/impl ', 6);
        expect(setText).toHaveBeenCalledWith('/impl ');
    });

    // T3: selectSkill with a ref where ref.current is null falls back to setText
    it('selectSkill with null ref.current falls back to setText', () => {
        const { result } = renderHook(() => useSlashCommands(skills));
        const setText = vi.fn();
        const ref: React.RefObject<RichTextInputHandle> = { current: null };

        openMenu(result.current);

        act(() => {
            result.current.selectSkill('impl', '/im', setText, ref);
        });

        expect(setText).toHaveBeenCalledWith('/impl ');
    });

    // T4: After selectSkill (either path), menuVisible is false
    it('menuVisible is false after selectSkill', () => {
        const { result } = renderHook(() => useSlashCommands(skills));
        const setText = vi.fn();

        openMenu(result.current);
        expect(result.current.menuVisible).toBe(true);

        act(() => {
            result.current.selectSkill('impl', '/im', setText);
        });

        expect(result.current.menuVisible).toBe(false);
    });

    // T5: handleKeyDown accepts React.KeyboardEvent<HTMLElement> (compile-time check)
    it('handleKeyDown accepts HTMLElement keyboard events', () => {
        const { result } = renderHook(() => useSlashCommands(skills));

        openMenu(result.current);

        // Create a keyboard event typed as HTMLElement (not HTMLTextAreaElement)
        const event: React.KeyboardEvent<HTMLElement> = {
            key: 'Escape',
            preventDefault: vi.fn(),
        } as unknown as React.KeyboardEvent<HTMLElement>;

        let consumed = false;
        act(() => {
            consumed = result.current.handleKeyDown(event);
        });

        expect(consumed).toBe(true);
        expect(event.preventDefault).toHaveBeenCalled();
    });

    // T6: handleInputChange + menu visibility smoke test
    it('handleInputChange drives menu visibility correctly', () => {
        const { result } = renderHook(() => useSlashCommands(skills));

        // Initially menu is hidden
        expect(result.current.menuVisible).toBe(false);

        // Typing a slash command opens the menu
        act(() => {
            result.current.handleInputChange('/d', 2);
        });
        expect(result.current.menuVisible).toBe(true);
        expect(result.current.menuFilter).toBe('d');
        expect(result.current.filteredSkills.map(skill => skill.name)).toEqual(['draft', 'go-deep']);

        // Typing non-slash text closes the menu
        act(() => {
            result.current.handleInputChange('hello', 5);
        });
        expect(result.current.menuVisible).toBe(false);
    });

    it('finds substring matches while ranking prefix matches first', () => {
        const rankedSkills: SkillItem[] = [
            { name: 'skill-hardening', kind: 'builtin' },
            { name: 'hard-reset', kind: 'skill' },
            { name: 'try-hard', kind: 'skill' },
        ];
        const { result } = renderHook(() => useSlashCommands(rankedSkills));

        act(() => {
            result.current.handleInputChange('/hard', 5);
        });

        expect(result.current.filteredSkills.map(skill => skill.name)).toEqual([
            'hard-reset',
            'skill-hardening',
            'try-hard',
        ]);
    });

    // T7: cursor is placed after the inserted skill name + space (regression: was jumping to start)
    it('selectSkill passes cursor position after /${name}<space> to setValue', () => {
        const { result } = renderHook(() => useSlashCommands(skills));
        const setText = vi.fn();
        const setValue = vi.fn();
        const ref: React.RefObject<RichTextInputHandle> = {
            current: { setValue, getValue: vi.fn(() => ''), focus: vi.fn() },
        };

        // Simulate "/go-" typed at start, cursor at 4
        act(() => { result.current.handleInputChange('/go-', 4); });
        act(() => { result.current.selectSkill('go-deep', '/go-', setText, ref); });

        // cursor = 0 + 1 + 7 + 1 = 9
        expect(setValue).toHaveBeenCalledWith('/go-deep ', 9);
    });

    describe('activeCommandHint', () => {
        it('is null when input is empty', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            expect(result.current.activeCommandHint).toBeNull();
        });

        it('returns args when input is exactly /cron', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/cron', 5); });
            expect(result.current.activeCommandHint).toBe('[interval] <prompt>');
        });

        it('returns args when input is /cron with trailing space (separator)', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/cron ', 6); });
            expect(result.current.activeCommandHint).toBe('[interval] <prompt>');
        });

        it('is null when user has typed an argument after /cron', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/cron 5m', 8); });
            expect(result.current.activeCommandHint).toBeNull();
        });

        it('is null for /model (no args defined)', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/model', 6); });
            expect(result.current.activeCommandHint).toBeNull();
        });

        it('is null when skills list has no cron entry', () => {
            const { result } = renderHook(() => useSlashCommands(skills));
            act(() => { result.current.handleInputChange('/cron', 5); });
            expect(result.current.activeCommandHint).toBeNull();
        });

        it('clears after typing a real argument', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/cron ', 6); });
            expect(result.current.activeCommandHint).toBe('[interval] <prompt>');
            act(() => { result.current.handleInputChange('/cron 5m', 8); });
            expect(result.current.activeCommandHint).toBeNull();
        });

        it('returns args when input is exactly /delegate', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/delegate', 9); });
            expect(result.current.activeCommandHint).toBe('[provider] <task>');
        });

        it('returns args when input is /delegate with trailing space', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/delegate ', 10); });
            expect(result.current.activeCommandHint).toBe('[provider] <task>');
        });

        it('clears once /delegate has argument text, and restores when deleted', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/delegate claude', 16); });
            expect(result.current.activeCommandHint).toBeNull();
            act(() => { result.current.handleInputChange('/delegate ', 10); });
            expect(result.current.activeCommandHint).toBe('[provider] <task>');
        });

        it('is null when skills list has no delegate entry', () => {
            const { result } = renderHook(() => useSlashCommands(skills));
            act(() => { result.current.handleInputChange('/delegate', 9); });
            expect(result.current.activeCommandHint).toBeNull();
        });

        // Regression: the hint used to be matched with an unanchored /cron
        // pattern, so a command name ending in a hinted name would show it too.
        it('is null for a longer command that merely ends in a hinted name', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            act(() => { result.current.handleInputChange('/sub-delegate', 13); });
            expect(result.current.activeCommandHint).toBeNull();
        });

        it('shows the canvas artifact hint until request text is entered', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta, ALL_FEATURES));
            act(() => { result.current.handleInputChange('/canvas ', 8); });
            expect(result.current.activeCommandHint).toBe('<what to create>');
            act(() => { result.current.handleInputChange('/canvas draw auth', 17); });
            expect(result.current.activeCommandHint).toBeNull();
        });
    });

    describe('parseAndExtract', () => {
        it('activates the delegate skill and keeps the task text as the prompt', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            const parsed = result.current.parseAndExtract('/delegate claude Review the plan');
            expect(parsed.metaCommands).toContain('delegate');
            expect(parsed.skills).toContain('delegate');
            expect(parsed.prompt).toBe('claude Review the plan');
        });

        it('does not duplicate the delegate skill when it is also a known skill', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            const parsed = result.current.parseAndExtract('/delegate Review the plan');
            expect(parsed.skills.filter(s => s === 'delegate')).toHaveLength(1);
        });

        it('leaves a bare /delegate with no task as an empty prompt', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta));
            const parsed = result.current.parseAndExtract('/delegate');
            expect(parsed.skills).toContain('delegate');
            expect(parsed.prompt).toBe('');
        });

        it('keeps /goal in the prompt and never sends it as a skill', () => {
            const withGoal: SkillItem[] = [...skillsWithMeta, { name: 'goal', args: '<condition>', kind: 'builtin' }];
            const { result } = renderHook(() => useSlashCommands(withGoal, ALL_FEATURES));
            const parsed = result.current.parseAndExtract('/goal all tests pass');
            expect(parsed.skills).not.toContain('goal');
            expect(parsed.metaCommands).toEqual([]);
            expect(parsed.prompt).toBe('/goal all tests pass');
        });

        it('turns /canvas into the selected canvas skill and preserves the request', () => {
            const { result } = renderHook(() => useSlashCommands(skillsWithMeta, ALL_FEATURES));
            const parsed = result.current.parseAndExtract('/canvas build a revenue dashboard');
            expect(parsed.metaCommands).toContain('canvas');
            expect(parsed.skills).toContain('canvas');
            expect(parsed.prompt).toBe('build a revenue dashboard');
        });

        it('does not activate /canvas when the canvas feature is disabled', () => {
            const { result } = renderHook(() => useSlashCommands(
                skillsWithMeta.filter(skill => skill.name !== 'canvas'),
                { cronEnabled: true, canvasEnabled: false },
            ));
            const parsed = result.current.parseAndExtract('/canvas build a dashboard');
            expect(parsed.metaCommands).not.toContain('canvas');
            expect(parsed.skills).not.toContain('canvas');
            expect(parsed.prompt).toBe('/canvas build a dashboard');
        });
    });

    it('inserts /canvas followed by a space for menu selection', () => {
        const { result } = renderHook(() => useSlashCommands(skillsWithMeta, ALL_FEATURES));
        const setText = vi.fn();
        act(() => { result.current.handleInputChange('/can', 4); });
        act(() => { result.current.selectSkill('canvas', '/can', setText); });
        expect(setText).toHaveBeenCalledWith('/canvas ');
    });

    it.each(['Enter', 'Tab'])('%s consumes the canvas menu selection key', key => {
        const { result } = renderHook(() => useSlashCommands(skillsWithMeta, ALL_FEATURES));
        act(() => { result.current.handleInputChange('/can', 4); });
        const event = { key, preventDefault: vi.fn() } as unknown as React.KeyboardEvent<HTMLElement>;
        let consumed = false;
        act(() => { consumed = result.current.handleKeyDown(event); });
        expect(consumed).toBe(true);
        expect(event.preventDefault).toHaveBeenCalled();
    });

    // filteredSkills must be built-in-first so the hook's highlightIndex→item
    // mapping stays aligned with SlashCommandMenu's rendered row order.
    it('orders filteredSkills built-in-first (matches menu render order)', () => {
        const mixed: SkillItem[] = [
            { name: 'compact-notes', description: 'a skill', kind: 'skill' },
            { name: 'compact', description: 'Compact the conversation', kind: 'builtin' },
        ];
        const { result } = renderHook(() => useSlashCommands(mixed));
        // "/comp" matches both; builtin must come first
        act(() => { result.current.handleInputChange('/comp', 5); });
        expect(result.current.filteredSkills.map(s => s.name)).toEqual(['compact', 'compact-notes']);
    });

    // T8: cursor accounts for text before the slash
    it('selectSkill cursor is offset when slash is mid-string', () => {
        const { result } = renderHook(() => useSlashCommands(skills));
        const setText = vi.fn();
        const setValue = vi.fn();
        const ref: React.RefObject<RichTextInputHandle> = {
            current: { setValue, getValue: vi.fn(() => ''), focus: vi.fn() },
        };

        // Simulate "hello /dr" with slash at index 6, cursor at 9
        act(() => { result.current.handleInputChange('hello /dr', 9); });
        act(() => { result.current.selectSkill('draft', 'hello /dr', setText, ref); });

        // cursor = 6 + 1 + 5 + 1 = 13
        expect(setValue).toHaveBeenCalledWith('hello /draft ', 13);
    });
});
