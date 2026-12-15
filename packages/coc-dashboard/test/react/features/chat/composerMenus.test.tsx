import { describe, it, expect, vi } from 'vitest';
import type React from 'react';
import {
    handleComposerMenuKeys,
    routeComposerInput,
    selectComposerSlash,
    type ComposerMenuState,
} from '../../../../src/react/features/chat/composerMenus';

function makeState(overrides: Partial<ComposerMenuState> = {}) {
    const editor = { setValue: vi.fn(), focus: vi.fn() };
    const state = {
        value: 'hi /re',
        setValue: vi.fn(),
        richTextRef: { current: editor },
        slashCommands: {
            menuVisible: false, menuFilter: '', filteredSkills: [{ name: 'review' }, { name: 'model' }], highlightIndex: 0,
            handleInputChange: vi.fn(), handleKeyDown: vi.fn(() => false), selectSkill: vi.fn(), dismissMenu: vi.fn(),
        },
        modelCommand: {
            modelMenuVisible: false, modelFilter: '', filteredModels: [{ id: 'm1' }], modelHighlightIndex: 0,
            modelOverride: null, setModelOverride: vi.fn(), handleModelSelect: vi.fn(), showModelMenu: vi.fn(),
            dismissModelMenu: vi.fn(), handleModelKeyDown: vi.fn(() => false), setModelFilter: vi.fn(),
        },
        repoMentions: {
            menuVisible: false, menuFilter: '', filteredMembers: [{ name: 'app' }], highlightIndex: 0,
            handleInputChange: vi.fn(), handleKeyDown: vi.fn(() => false), selectMember: vi.fn(), dismissMenu: vi.fn(),
        },
        fileMentions: {
            menuVisible: false, results: [{ path: 'a.ts' }], highlightIndex: 0,
            handleInputChange: vi.fn(), handleKeyDown: vi.fn(() => false), selectResult: vi.fn(), dismissMenu: vi.fn(),
        },
        beforeInsert: vi.fn(),
        ...overrides,
    } as unknown as ComposerMenuState;
    return { state, editor };
}

const key = (k: string) => ({ key: k }) as React.KeyboardEvent<HTMLElement>;

describe('composerMenus', () => {
    it('routes typing to the model filter while the model picker is open, else to every menu', () => {
        const { state } = makeState();
        routeComposerInput(state, 'abc', 3);
        expect(state.slashCommands.handleInputChange).toHaveBeenCalledWith('abc', 3);
        expect(state.repoMentions.handleInputChange).toHaveBeenCalledWith('abc', 3);
        expect(state.fileMentions.handleInputChange).toHaveBeenCalledWith('abc', 3);

        (state.modelCommand as { modelMenuVisible: boolean }).modelMenuVisible = true;
        routeComposerInput(state, 'gpt', 3);
        expect(state.modelCommand!.setModelFilter).toHaveBeenCalledWith('gpt');
        expect(state.slashCommands.handleInputChange).toHaveBeenCalledTimes(1);
    });

    it('returns false when no popup takes the key', () => {
        const { state } = makeState();
        expect(handleComposerMenuKeys(state, key('Enter'))).toBe(false);
    });

    it('picks the highlighted skill on Enter and runs beforeInsert first', () => {
        const { state, editor } = makeState();
        vi.mocked(state.slashCommands.handleKeyDown).mockReturnValue(true);
        expect(handleComposerMenuKeys(state, key('Enter'))).toBe(true);
        expect(state.beforeInsert).toHaveBeenCalled();
        expect(state.slashCommands.selectSkill).toHaveBeenCalledWith('review', 'hi /re', state.setValue, state.richTextRef);
        expect(editor.focus).toHaveBeenCalled();
    });

    it('does not pick on navigation keys', () => {
        const { state } = makeState();
        vi.mocked(state.repoMentions.handleKeyDown).mockReturnValue(true);
        expect(handleComposerMenuKeys(state, key('ArrowDown'))).toBe(true);
        expect(state.repoMentions.selectMember).not.toHaveBeenCalled();
    });

    it('gives the model picker priority over the other menus', () => {
        const { state } = makeState();
        vi.mocked(state.modelCommand!.handleModelKeyDown).mockReturnValue(true);
        vi.mocked(state.slashCommands.handleKeyDown).mockReturnValue(true);
        handleComposerMenuKeys(state, key('Tab'));
        expect(state.modelCommand!.handleModelSelect).toHaveBeenCalledWith('m1');
        expect(state.slashCommands.handleKeyDown).not.toHaveBeenCalled();
    });

    it('picks repo and file rows', () => {
        const { state } = makeState();
        vi.mocked(state.repoMentions.handleKeyDown).mockReturnValue(true);
        handleComposerMenuKeys(state, key('Enter'));
        expect(state.repoMentions.selectMember).toHaveBeenCalledWith('app', 'hi /re', state.setValue, state.richTextRef);

        const file = makeState().state;
        vi.mocked(file.fileMentions.handleKeyDown).mockReturnValue(true);
        handleComposerMenuKeys(file, key('Tab'));
        expect(file.fileMentions.selectResult).toHaveBeenCalledWith({ path: 'a.ts' }, 'hi /re', file.setValue, file.richTextRef);
    });

    it('/model clears the composer and opens the model picker', () => {
        const { state, editor } = makeState();
        selectComposerSlash(state, 'model');
        expect(state.setValue).toHaveBeenCalledWith('');
        expect(editor.setValue).toHaveBeenCalledWith('');
        expect(state.slashCommands.dismissMenu).toHaveBeenCalled();
        expect(state.modelCommand!.showModelMenu).toHaveBeenCalled();
        expect(state.slashCommands.selectSkill).not.toHaveBeenCalled();
    });

    it('/model is an ordinary skill when the composer has no model picker', () => {
        const { state } = makeState({ modelCommand: undefined });
        selectComposerSlash(state, 'model');
        expect(state.slashCommands.selectSkill).toHaveBeenCalledWith('model', 'hi /re', state.setValue, state.richTextRef);
    });
});
