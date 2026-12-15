import type React from 'react';
import type { RichTextInputHandle } from '../../shared/RichTextInput';
import type { SkillItem } from './SlashCommandMenu';
import { SlashCommandMenu } from './SlashCommandMenu';
import { RepoMentionMenu, repoMentionText } from './RepoMentionMenu';
import { FileMentionMenu } from './FileMentionMenu';
import { useRepoMentionEntries } from './hooks/useRepoMentionEntries';
import { useFileMentionRepos } from './hooks/useFileMentionRepos';
import { isRepoGroupWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { useRepoGroupMembers } from '../../repos/useRepoGroupMembers';
import type { UseSlashCommandsResult } from './hooks/useSlashCommands';
import type { UseModelCommandResult } from './hooks/useModelCommand';
import { useRepoMentions, type UseRepoMentionsResult } from './hooks/useRepoMentions';
import { useFileMentions, type UseFileMentionsResult } from './hooks/useFileMentions';
import { usePromptAutocomplete, type UsePromptAutocompleteOptions } from '../../hooks/usePromptAutocomplete';
import { usePromptAutocompleteEnabled } from '../../hooks/usePromptAutocompleteEnabled';
import { mergeGhostSources, useWordHint, type UseWordHintResult } from '../../hooks/useWordHint';

export type ComposerSlashCommands = Omit<UseSlashCommandsResult, 'parseAndExtract' | 'activeCommandHint'>
    & { activeCommandHint?: string | null };

/**
 * The composer's text plus the autocomplete hooks that edit it. Shared by the
 * new-chat and follow-up composers so both route typing, keys and menu picks
 * the same way.
 */
export interface ComposerMenuState {
    value: string;
    setValue: (v: string) => void;
    richTextRef: React.RefObject<RichTextInputHandle>;
    slashCommands: ComposerSlashCommands;
    /** Omitted when the composer has no `/model` picker. */
    modelCommand?: UseModelCommandResult;
    repoMentions: UseRepoMentionsResult;
    fileMentions: UseFileMentionsResult;
    /** Inline ghost completion; Tab accepts it, Escape dismisses it. */
    ghost: UseWordHintResult;
    setCursorPos: (pos: number) => void;
    /** Runs right before a menu pick or ghost accept rewrites the composer text. */
    beforeInsert?: () => void;
}

/**
 * Server prompt completion merged with the client word hint. Pass
 * `enabled: false` while the composer is busy or a popup is open.
 */
export function useComposerGhost(opts: UsePromptAutocompleteOptions): UseWordHintResult {
    const serverEnabled = usePromptAutocompleteEnabled();
    const autocomplete = usePromptAutocomplete({ ...opts, enabled: serverEnabled && opts.enabled });
    // The server completion wins when present.
    const wordHint = useWordHint({ text: opts.text, cursorPos: opts.cursorPos, enabled: opts.enabled });
    return mergeGhostSources(opts.text, autocomplete, wordHint);
}

/**
 * `#repo` mentions (repo-group chats only, once membership resolves; remote
 * servers' repos insert as `#repo@server`) and file-path mentions across every
 * repo the chat can see.
 */
export function useComposerMentions(workspaceId: string | undefined, baseUrl: string | undefined, enabled: boolean) {
    const repoMentionsEnabled = isRepoGroupWorkspaceId(workspaceId);
    const repoGroupMembers = useRepoGroupMembers(workspaceId ?? '', baseUrl, repoMentionsEnabled);
    const repoMentions = useRepoMentions(useRepoMentionEntries(repoGroupMembers, workspaceId), repoMentionsEnabled);
    const fileMentions = useFileMentions(useFileMentionRepos(workspaceId, repoGroupMembers), enabled);
    return { repoGroupMembers, repoMentions, fileMentions };
}

/** Feed an editor change to the open `/model` filter, or else to the `/`, `#repo` and file menus. */
export function routeComposerInput(s: ComposerMenuState, val: string, cursorPos: number): void {
    if (s.modelCommand?.modelMenuVisible) {
        s.modelCommand.setModelFilter(val);
        return;
    }
    s.slashCommands.handleInputChange(val, cursorPos);
    s.repoMentions.handleInputChange(val, cursorPos);
    s.fileMentions.handleInputChange(val, cursorPos);
}

/** Insert a skill, or swap the composer over to the model picker for `/model`. */
export function selectComposerSlash(s: ComposerMenuState, name: string): void {
    if (name === 'model' && s.modelCommand) {
        s.setValue('');
        s.richTextRef.current?.setValue('');
        s.slashCommands.dismissMenu();
        s.modelCommand.showModelMenu();
    } else {
        s.beforeInsert?.();
        s.slashCommands.selectSkill(name, s.value, s.setValue, s.richTextRef);
    }
    s.richTextRef.current?.focus();
}

function selectComposerRepo(s: ComposerMenuState, mention: string): void {
    s.beforeInsert?.();
    s.repoMentions.selectMember(mention, s.value, s.setValue, s.richTextRef);
    s.richTextRef.current?.focus();
}

function selectComposerFile(s: ComposerMenuState, result: UseFileMentionsResult['results'][number]): void {
    s.beforeInsert?.();
    s.fileMentions.selectResult(result, s.value, s.setValue, s.richTextRef);
    s.richTextRef.current?.focus();
}

/**
 * Give the key to whichever popup is open, in priority order: `/model`
 * picker, `/` menu, `#repo` menu, file menu (Enter/Tab picks the highlighted
 * row); then Tab accepts and Escape dismisses the ghost completion. Returns
 * true when the key was consumed.
 */
export function handleComposerKeys(s: ComposerMenuState, e: React.KeyboardEvent<HTMLElement>): boolean {
    const pick = e.key === 'Enter' || e.key === 'Tab';
    const { modelCommand, slashCommands, repoMentions, fileMentions } = s;
    if (modelCommand?.handleModelKeyDown(e)) {
        const model = pick ? modelCommand.filteredModels[modelCommand.modelHighlightIndex] : undefined;
        if (model) {
            modelCommand.handleModelSelect(model.id);
        }
        return true;
    }
    if (slashCommands.handleKeyDown(e)) {
        const skill = pick ? slashCommands.filteredSkills[slashCommands.highlightIndex] : undefined;
        if (skill) {
            selectComposerSlash(s, skill.name);
        }
        return true;
    }
    if (repoMentions.handleKeyDown(e)) {
        const member = pick ? repoMentions.filteredMembers[repoMentions.highlightIndex] : undefined;
        if (member?.name) {
            selectComposerRepo(s, repoMentionText(member));
        }
        return true;
    }
    if (fileMentions.handleKeyDown(e)) {
        const result = pick ? fileMentions.results[fileMentions.highlightIndex] : undefined;
        if (result) {
            selectComposerFile(s, result);
        }
        return true;
    }
    const { ghost } = s;
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && ghost.completion) {
        e.preventDefault();
        const next = ghost.accept();
        s.beforeInsert?.();
        s.setValue(next);
        s.richTextRef.current?.setValue(next, next.length);
        s.setCursorPos(next.length);
        ghost.dismiss();
        return true;
    }
    if (e.key === 'Escape' && ghost.completion) {
        e.preventDefault();
        ghost.dismiss();
        return true;
    }
    return false;
}

/** The `/`, `#repo` and file popups, positioned by the composer card that renders them. */
export function ComposerMenus({ state, skills }: { state: ComposerMenuState; skills: SkillItem[] }) {
    const { slashCommands, repoMentions, fileMentions } = state;
    return (
        <>
            <SlashCommandMenu
                skills={skills}
                filter={slashCommands.menuFilter}
                onSelect={(name) => selectComposerSlash(state, name)}
                onDismiss={slashCommands.dismissMenu}
                visible={slashCommands.menuVisible}
                highlightIndex={slashCommands.highlightIndex}
            />
            <RepoMentionMenu
                members={repoMentions.filteredMembers}
                onSelect={(name) => selectComposerRepo(state, name)}
                onDismiss={repoMentions.dismissMenu}
                visible={repoMentions.menuVisible}
                highlightIndex={repoMentions.highlightIndex}
            />
            <FileMentionMenu
                results={fileMentions.results}
                onSelect={(result) => selectComposerFile(state, result)}
                onDismiss={fileMentions.dismissMenu}
                visible={fileMentions.menuVisible}
                highlightIndex={fileMentions.highlightIndex}
            />
        </>
    );
}
