/**
 * RunLocationIcon — one small icon saying where a chat runs, with the machine
 * named in its hover tip:
 *
 *   - laptop (grey):  this computer, in the project's folder
 *   - box (grey):     this computer, in the chat's own sandbox
 *   - cloud (blue):   a remote server, in the project's folder there
 *   - box (blue):     a remote server, in the chat's own sandbox
 *   - struck box:     the chat's sandbox was closed (work kept on its branch) or deleted
 *
 * Shown in chat headers and beside the time on Threads tab rows. The tip is a
 * hover card that stays open while the pointer is over it, so its text (the
 * sandbox branch above all) can be selected, and the branch has a copy button.
 * A sandbox thread's card also lists how long its startup took, step by step.
 */

import { useEffect, useRef, useState } from 'react';
import { LOCAL_SANDBOX_SERVER_ID } from '@plusplusoneplusplus/coc-shared/coc';
import { SandboxState, type SandboxThread } from '@plusplusoneplusplus/coc-api';
import { HoverCard } from '../../shared/link-chips/PrHoverCard';
import { cn } from '../../ui/cn';
import { formatStepDuration, type StartupRow, type ThreadStartupTimes } from '../../shared/sandboxStartup';
import { getHostname } from '../../utils/config';
import type { ShellProject } from './projectsModel';
import { tr } from '../../../i18n';

export type RunLocationKind = 'local' | 'local-sandbox' | 'remote' | 'remote-sandbox';

export interface RunLocation {
    kind: RunLocationKind;
    /** The machine's display name (this computer's short hostname, or the remote's label). */
    machine: string;
    /** The sandbox's branch, when known. */
    branch?: string;
    /** The sandbox is gone: closed (`parked`, work kept on its branch) or deleted (`removed`). */
    closed?: 'parked' | 'removed';
    /** A sandbox thread's startup timings, when its host kept them. */
    startup?: ThreadStartupTimes;
}

type ProjectHost = Pick<ShellProject, 'baseUrl' | 'serverLabel' | 'serverId'>;

function localName(): string {
    try { return getHostname()?.trim() || ''; } catch { return ''; }
}

/** Where a chat in the project's own folder runs: this computer, or the server that owns the project. */
export function projectRunLocation(project: ProjectHost | null | undefined): RunLocation {
    if (project?.baseUrl) return { kind: 'remote', machine: project.serverLabel ?? project.serverId ?? tr('projects.aRemoteServer') };
    return { kind: 'local', machine: localName() };
}

/** Where a project's sandbox chat runs. */
export function sandboxRunLocation(project: ProjectHost | null | undefined, chat: Pick<SandboxThread, 'serverId'> & Partial<Pick<SandboxThread, 'serverLabel' | 'branch' | 'keptBranches' | 'sandboxState'>>): RunLocation {
    const closed: RunLocation['closed'] = chat.sandboxState === SandboxState.PARKED ? 'parked' : chat.sandboxState === SandboxState.REMOVED ? 'removed' : undefined;
    const heldOn = closed === 'parked' && chat.keptBranches?.length ? chat.keptBranches.join(', ') : chat.branch;
    const branch = {
        ...(heldOn ? { branch: heldOn } : {}),
        ...(closed ? { closed } : {}),
    };
    if (chat.serverId === LOCAL_SANDBOX_SERVER_ID) {
        return project?.baseUrl
            ? { kind: 'remote-sandbox', machine: project.serverLabel ?? project.serverId ?? tr('projects.aRemoteServer'), ...branch }
            : { kind: 'local-sandbox', machine: localName(), ...branch };
    }
    return { kind: 'remote-sandbox', machine: chat.serverLabel || chat.serverId, ...branch };
}

/** A sandbox location with its thread's startup timings (left as is when there are none). */
export function withStartup(location: RunLocation, startup: ThreadStartupTimes | undefined): RunLocation {
    return startup ? { ...location, startup } : location;
}

/** The tip: a heading naming the machine, and a line saying folder or sandbox (with its branch). */
export function runLocationTip(location: RunLocation): { heading: string; line: string } {
    const remote = location.kind === 'remote' || location.kind === 'remote-sandbox';
    const heading = remote
        ? tr('projects.runsOnMachine', { machine: location.machine })
        : location.machine ? tr('projects.runsOnThisComputerMachine', { machine: location.machine }) : tr('projects.runsOnThisComputer');
    const sandbox = location.kind === 'local-sandbox' || location.kind === 'remote-sandbox';
    const line = !sandbox
        ? tr('projects.inTheProjectFolder')
        : location.closed === 'parked'
            ? tr('projects.sandboxClosedValue', { value: location.branch ? tr('projects.workKeptOnBranch', { branch: location.branch }) : '' })
            : location.closed === 'removed'
                ? tr('projects.sandboxDeletedValue', { value: location.branch ? tr('projects.workWasOnBranch', { branch: location.branch }) : '' })
                : tr('projects.inItsOwnSandboxValue', { value: location.branch ? ` · ${location.branch}` : '' });
    return { heading, line };
}

const LAPTOP = <g><rect x="3" y="3.5" width="10" height="7" rx="1" /><path d="M1.5 12.5h13" /></g>;
const CLOUD = <path d="M4.5 12.5h7.2a2.8 2.8 0 0 0 .4-5.6A4 4 0 0 0 4.4 6.2a3.2 3.2 0 0 0 .1 6.3z" />;
const BOX = <g><path d="M8 1.8 13.5 4.6v6.8L8 14.2 2.5 11.4V4.6z" /><path d="M2.5 4.6 8 7.4l5.5-2.8M8 7.4v6.8" /></g>;

/** The sandbox box with a diagonal strike, for a closed or deleted sandbox. */
const BOX_CLOSED = <g>{BOX}<path d="M1.5 1.5 14.5 14.5" strokeLinecap="round" /></g>;

const GLYPHS: Record<RunLocationKind, JSX.Element> = { 'local': LAPTOP, 'local-sandbox': BOX, 'remote': CLOUD, 'remote-sandbox': BOX };

const COPY_ICON = <g><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" /></g>;
const CHECK_ICON = <path d="m3.5 8.5 3 3 6-7" />;

/** Copies the sandbox branch name; shows a check for a moment after copying. */
function CopyBranchButton({ branch }: { branch: string }) {
    const [copied, setCopied] = useState(false);
    const timer = useRef<number | undefined>(undefined);
    useEffect(() => () => window.clearTimeout(timer.current), []);
    const copy = async () => {
        try {
            await navigator.clipboard?.writeText(branch);
            setCopied(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 1500);
        } catch {
            // Clipboard unavailable: the branch is selectable text in the card.
        }
    };
    return (
        <button type="button" onClick={copy} data-testid="run-location-copy-branch"
            aria-label={copied ? tr('projects.copiedBranchName') : tr('projects.copyBranchName')} title={copied ? tr('common.copied') : tr('projects.copyBranchName')}
            className="inline-flex flex-none items-center justify-center w-5 h-5 rounded text-[#6b6b6b] dark:text-[#a0a0a0] hover:bg-black/5 dark:hover:bg-white/10 hover:text-[#1a1a1a] dark:hover:text-white">
            <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
                {copied ? CHECK_ICON : COPY_ICON}
            </svg>
        </button>
    );
}

/** The hover card body: selectable heading and line, and the branch with a copy button. */
export function RunLocationCard({ location }: { location: RunLocation }) {
    const tip = runLocationTip(location);
    const sandbox = location.kind === 'local-sandbox' || location.kind === 'remote-sandbox';
    return (
        <div data-testid="run-location-tip" className="max-w-[362px] select-text cursor-auto">
            <div className="font-semibold text-[#1a1a1a] dark:text-[#f0f0f0]">{tip.heading}</div>
            {sandbox && location.branch ? (
                <div className="flex items-start gap-1.5">
                    <span className="min-w-0 break-all">{tip.line.slice(0, tip.line.length - location.branch.length)}<span data-testid="run-location-branch">{location.branch}</span></span>
                    <CopyBranchButton branch={location.branch} />
                </div>
            ) : (
                <div>{tip.line}</div>
            )}
            {sandbox && location.startup ? <StartupTimes startup={location.startup} /> : null}
        </div>
    );
}

function StartupLine({ row, strong, testId }: { row: StartupRow; strong?: boolean; testId: string }) {
    return (
        <div data-testid={testId} data-failed={row.failed ? 'true' : undefined}
            className={cn('flex justify-between gap-4', strong && 'font-semibold text-[#1a1a1a] dark:text-[#f0f0f0]', row.failed && 'text-[#b42318] dark:text-[#ff8a80]')}>
            <span className="min-w-0 break-words">{row.label}</span>
            <span className="flex-none tabular-nums">{formatStepDuration(row.ms)}</span>
        </div>
    );
}

/** Startup: milestones from the thread's start, then each sandbox step (the slowest in bold). */
function StartupTimes({ startup }: { startup: ThreadStartupTimes }) {
    return (
        <div data-testid="run-location-startup" className="mt-2 border-t border-black/10 dark:border-white/10 pt-1.5 text-[12px]">
            <div className="font-semibold text-[#1a1a1a] dark:text-[#f0f0f0]">{tr('projects.startup')}</div>
            {startup.milestones.map(row => <StartupLine key={row.label} row={row} testId="run-location-startup-milestone" />)}
            {startup.steps.length > 0 && (
                <div className="mt-1 text-[#6b6b6b] dark:text-[#a0a0a0]">
                    {startup.steps.map((row, i) => <StartupLine key={`${row.label}-${i}`} row={row} strong={row === startup.slowest} testId="run-location-startup-step" />)}
                </div>
            )}
        </div>
    );
}

export function RunLocationIcon({ location, size = 13, className, focusable = false, testId = 'run-location-icon' }: {
    location: RunLocation;
    size?: number;
    className?: string;
    /** Headers make it keyboard-focusable; rows sit inside a button and leave it out of the tab order. */
    focusable?: boolean;
    testId?: string;
}) {
    const tip = runLocationTip(location);
    const remote = location.kind === 'remote' || location.kind === 'remote-sandbox';
    return (
        <HoverCard className="inline-flex flex-none" testId={`${testId}-hover`} card={() => <RunLocationCard location={location} />}>
            <span role="img" aria-label={`${tip.heading}. ${tip.line}`}
                tabIndex={focusable ? 0 : undefined} data-testid={testId} data-kind={location.kind} data-closed={location.closed}
                className={cn('inline-flex flex-none items-center justify-center rounded outline-none focus-visible:ring-1 focus-visible:ring-[#5b4bdb]',
                    remote && !location.closed ? 'text-[#0b5cad] dark:text-[#7ab8ff]' : 'text-[#6b6b6b] dark:text-[#a0a0a0]', className)}>
                <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
                    {location.closed && (location.kind === 'local-sandbox' || location.kind === 'remote-sandbox') ? BOX_CLOSED : GLYPHS[location.kind]}
                </svg>
            </span>
        </HoverCard>
    );
}
