/**
 * RepoGroupGitMemberChips — one-click repo switcher above a repo group's Git
 * list.
 *
 * Every healthy member is a chip (name plus dirty/ahead/behind badges from the
 * group's one batch git-info read), so switching is one click instead of
 * opening a dropdown and scanning it. Past `MAX_CHIPS` members, the first ones
 * stay chips (the selected member always among them). The row ends with the
 * full searchable picker ("+N" when members are hidden), which also lists stale
 * members, disabled.
 *
 * Alt+1…9 jump to a chip and Alt+[ / Alt+] cycle through healthy members; the
 * host (`RepoGroupGitTab`) handles those keys while focus is inside the Git
 * list. Hovering a chip asks the host to prefetch that repo.
 */

import { cn } from '../ui/cn';
import type { RepoGroupMember } from './repoGroupService';
import type { RepoGroupMemberGitInfo } from './useRepoGroupMemberGitInfo';
import { RepoGroupGitMemberPicker, RepoGroupMemberGitStatus, repoGroupMemberLabel } from './RepoGroupGitMemberPicker';

/** Most chips drawn before the rest move behind "+N". */
export const MAX_CHIPS = 6;

/** The members drawn as chips, in group order, always including `selectedId`. */
export function repoGroupChipMembers(members: readonly RepoGroupMember[], selectedId: string | undefined): RepoGroupMember[] {
    const healthy = members.filter(member => !member.stale);
    if (healthy.length <= MAX_CHIPS) return healthy;
    const shown = healthy.slice(0, MAX_CHIPS - 1);
    const selected = healthy.find(member => member.workspaceId === selectedId);
    if (selected && !shown.includes(selected)) shown[shown.length - 1] = selected;
    return shown;
}

export interface RepoGroupGitMemberChipsProps {
    members: readonly RepoGroupMember[];
    selectedId: string | undefined;
    onSelect: (memberId: string) => void;
    /** Pointer rested on a chip: a good moment to warm that repo. */
    onHover?: (memberId: string) => void;
    gitInfo: RepoGroupMemberGitInfo;
}

export function RepoGroupGitMemberChips({ members, selectedId, onSelect, onHover, gitInfo }: RepoGroupGitMemberChipsProps) {
    const chips = repoGroupChipMembers(members, selectedId);
    const hidden = members.length - chips.length;
    const healthyIds = members.filter(member => !member.stale).map(member => member.workspaceId);
    return (
        <div
            role="toolbar"
            aria-label="Repositories"
            data-testid="repo-group-git-member-chips"
            className="flex flex-shrink-0 flex-wrap items-center gap-1 border-b border-[#e5e5e5] px-2 py-1.5 dark:border-[#333]"
        >
            {chips.map(member => {
                const memberId = member.workspaceId;
                const active = memberId === selectedId;
                const index = healthyIds.indexOf(memberId);
                const branch = gitInfo[memberId]?.branch;
                const shortcut = index >= 0 && index < 9 ? `Alt+${index + 1}` : null;
                const label = repoGroupMemberLabel(member);
                return (
                    <button
                        key={memberId}
                        type="button"
                        aria-pressed={active}
                        title={[label, branch, shortcut].filter(Boolean).join(' · ')}
                        data-testid={`repo-group-git-member-chip-${memberId}`}
                        data-active={active ? '' : undefined}
                        onClick={() => { if (!active) onSelect(memberId); }}
                        onPointerEnter={() => { if (!active) onHover?.(memberId); }}
                        onFocus={() => { if (!active) onHover?.(memberId); }}
                        className={cn(
                            'flex h-6 min-w-0 max-w-[12rem] cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs leading-none',
                            'focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5B4BDB]/50 dark:focus-visible:ring-[#8577F5]/60',
                            active
                                ? 'border-[#5B4BDB] bg-[#5B4BDB] text-white dark:border-[#8577F5] dark:bg-[#8577F5] dark:text-[#16132e]'
                                : 'border-[#d8d8dc] bg-white text-[#1f1f1f] hover:border-[#5B4BDB]/60 hover:bg-[#f3f1fd] dark:border-[#3c3c44] dark:bg-[#1e1e1e] dark:text-[#cccccc] dark:hover:border-[#8577F5]/60 dark:hover:bg-[#26233d]',
                        )}
                    >
                        <span className="min-w-0 truncate font-medium">{label}</span>
                        <RepoGroupMemberGitStatus memberId={memberId} gitInfo={gitInfo} inheritColor={active} />
                    </button>
                );
            })}
            {/* Every repo, searchable, stale ones listed disabled: "+N" when
                some members are not chips, else just its chevron. With no
                usable member it names that instead. */}
            <RepoGroupGitMemberPicker
                members={members}
                selectedId={selectedId}
                onSelect={onSelect}
                gitInfo={gitInfo}
                triggerLabel={chips.length === 0 ? undefined : hidden > 0 ? `+${hidden}` : ''}
            />
        </div>
    );
}
