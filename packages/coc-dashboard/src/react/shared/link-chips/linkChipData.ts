/**
 * Link chips — data layer.
 *
 * Loads the chat / PR state a chip shows (`GET /processes/:id`, and PullRequestService GetPullRequest /
 * ListPullRequestChats) and keeps it in a small page-wide cache: entries live for {@link LINK_CHIP_TTL_MS},
 * concurrent loads of one key share a request, and a failed load is remembered as `error` for the same TTL so a long
 * transcript never retries in a loop.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { CocClient } from '../../api/coc-client';
import { getSpaCocClient } from '../../api/cocClient';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { getWorkspaceSelectionId, parseRemoteCloneKey } from '../../repos/cloneIdentity';
import { resolveRepoOriginScope } from '../../repos/originScope';
import type { RepoData } from '../../repos/repoGrouping';
import { mapPrDetailToCardPr } from '../../features/chat/conversation/usePrChatStatusItems';
import type { PrStatusCardPr } from '../../features/chat/conversation/prStatusItem';
import {
    chatChipInfo,
    prChipState,
    remoteMatchesPr,
    type ChatChipInfo,
    type ChatChipProcess,
    type ChatLinkRef,
    type PrChipState,
    type PrLinkRef,
} from './linkChipModel';
import type { PullRequestCheck } from '@plusplusoneplusplus/coc-shared/coc';
import { buildCheckRowsFromChecks } from '../../features/pull-requests/pr-derived-data';
import { summarizeCheckRows, type CheckStatusSummary } from '../../features/pull-requests/PrChecksSummary';
import { prMergeInfo, type PrMergeInfo, type PrReviewerLike } from './prStatusModel';
import { chatReads } from '../../api/chatReads';
import { prReads } from '../../api/pullRequests';
import { tr } from '../../../i18n';

export const LINK_CHIP_TTL_MS = 60_000;

export type LinkChipEntry<T> =
    | { status: 'loading' }
    | { status: 'ready'; value: T }
    | { status: 'error' };

interface Slot {
    entry: LinkChipEntry<unknown>;
    at: number;
    promise?: Promise<void>;
}

const slots = new Map<string, Slot>();
const listeners = new Set<() => void>();
const LOADING: LinkChipEntry<never> = { status: 'loading' };
/** Bumped on every cache change, so a list can re-read many chips at once. */
let version = 0;

function notify(): void {
    version++;
    for (const listener of listeners) {listener();}
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** Starts (or reuses) the load for `key`. Fresh entries and in-flight loads are reused. */
export function loadLinkChip<T>(key: string, loader: () => Promise<T>, now = Date.now()): void {
    const slot = slots.get(key);
    if (slot?.promise) {return;}
    if (slot && slot.entry.status !== 'loading' && now - slot.at < LINK_CHIP_TTL_MS) {return;}
    const next: Slot = { entry: slot?.entry.status === 'ready' ? slot.entry : LOADING, at: now };
    next.promise = loader().then(
        value => { slots.set(key, { entry: { status: 'ready', value }, at: Date.now() }); },
        () => { slots.set(key, { entry: { status: 'error' }, at: Date.now() }); },
    ).finally(notify);
    slots.set(key, next);
}

export function readLinkChip<T>(key: string): LinkChipEntry<T> {
    return (slots.get(key)?.entry ?? LOADING) as LinkChipEntry<T>;
}

/** Test seam: forget every cached chip. */
export function clearLinkChipCache(): void {
    slots.clear();
    notify();
}

/** Subscribes to one chip's entry, loading it when absent or stale. `key` null = nothing to load. */
export function useLinkChip<T>(key: string | null, loader: () => Promise<T>): LinkChipEntry<T> {
    const entry = useSyncExternalStore(subscribe, () => (key ? readLinkChip<T>(key) : LOADING));
    useEffect(() => {
        if (key) {loadLinkChip(key, loader);}
        // `loader` is derived from `key`; reloading on its identity would refetch every render.
    }, [key]);
    return entry as LinkChipEntry<T>;
}

/** Re-renders the caller whenever any cached chip changes (for lists reading many keys). */
export function useLinkChipsVersion(): number {
    return useSyncExternalStore(subscribe, () => version);
}

// ── Chats ────────────────────────────────────────────────────────────────────

export interface ChatChipData {
    info: ChatChipInfo;
    /** The fetched chat, so the hover card can re-stage it once its PR count is known. */
    process: ChatChipProcess;
    /** The chat's owning workspace (its process metadata), for the PR count. */
    workspaceId?: string;
}

export function chatChipKey(ref: ChatLinkRef): string {
    return `chat:${ref.selectionId ?? ''}:${ref.processId}`;
}

function chatClient(ref: ChatLinkRef): { client: CocClient; workspace?: string } {
    const remote = parseRemoteCloneKey(ref.selectionId);
    return remote
        ? { client: getCocClientForWorkspace(ref.selectionId), workspace: remote.workspaceId }
        : { client: getSpaCocClient() };
}

export async function loadChatChip(ref: ChatLinkRef): Promise<ChatChipData> {
    const { client, workspace } = chatClient(ref);
    const result = await chatReads(client).get(ref.processId, {
        ...(workspace ? { workspace } : {}),
        exclude: ['conversation', 'toolCalls'],
    }, { priority: 'low' });
    const process = result?.process as unknown as ChatChipProcess | undefined;
    if (!process) {throw new Error(tr('shared.chatNotFound'));}
    return {
        info: chatChipInfo(process),
        process,
        ...(process.metadata?.workspaceId ? { workspaceId: process.metadata.workspaceId } : {}),
    };
}

export interface ChatPrCounts {
    total: number;
    open: number;
}

/**
 * How many PRs a chat opened, and how many are still open: its PR chat bindings
 * under its workspace's origin, each looked up like a PR link.
 */
export async function loadChatPrCounts(ref: ChatLinkRef, workspaceId: string, repos: readonly RepoData[]): Promise<ChatPrCounts> {
    const repo = repos.find(r => r?.workspace?.id === workspaceId);
    if (!repo) {return { total: 0, open: 0 };}
    const { originId } = resolveRepoOriginScope(repo);
    const selectionId = getWorkspaceSelectionId(repo.workspace);
    const client = getCocClientForWorkspace(selectionId);
    const response = await prReads(client).listChatBindingsForOrigin(originId, { workspaceId, taskId: ref.processId });
    const prIds = Object.keys(response?.bindings ?? {});
    const states = await Promise.all(prIds.map(prId => prReads(client)
        .getForOrigin(originId, prId, { workspaceId })
        .then(detail => prChipState(mapPrDetailToCardPr(detail)?.status))
        .catch(() => null)));
    return { total: prIds.length, open: states.filter(s => s === 'open' || s === 'draft').length };
}

// ── Pull requests ────────────────────────────────────────────────────────────

export interface PrChipData {
    pr: PrStatusCardPr;
    state: PrChipState;
    createdAt?: string;
    /** Mergeability and auto-merge / auto-complete, from the detail. */
    merge?: PrMergeInfo;
}

export function prChipKey(ref: PrLinkRef): string {
    return `pr:${ref.url.split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase()}`;
}

/** The registered workspace whose remote is the PR's repo; local workspaces first. */
export function findWorkspaceForPr(ref: PrLinkRef, repos: readonly RepoData[]): RepoData | null {
    const matches = repos.filter(repo => remoteMatchesPr(repo?.gitInfo?.remoteUrl || repo?.workspace?.remoteUrl, ref));
    return matches.find(repo => !parseRemoteCloneKey(getWorkspaceSelectionId(repo.workspace))) ?? matches[0] ?? null;
}

export async function loadPrChip(ref: PrLinkRef, repo: RepoData): Promise<PrChipData> {
    const { originId, workspaceId } = resolveRepoOriginScope(repo);
    const detail = await prReads(getCocClientForWorkspace(getWorkspaceSelectionId(repo.workspace)))
        .getForOrigin(originId, String(ref.number), { workspaceId });
    const pr = mapPrDetailToCardPr(detail);
    const state = prChipState(pr?.status);
    if (!pr || !state) {throw new Error(tr('shared.pullRequestDetailsUnavailable'));}
    const createdAt = readCreatedAt(detail);
    return { pr, state, ...(createdAt ? { createdAt } : {}), merge: prMergeInfo(detail, ref.provider) };
}

function readCreatedAt(detail: unknown): string | undefined {
    const value = (detail as { createdAt?: unknown } | null)?.createdAt;
    return typeof value === 'string' ? value : undefined;
}

// ── Live PR status (CI checks + reviews) ─────────────────────────────────────

/** What a PR hover card loads when it opens on an open PR: CI checks and reviews. */
export interface PrLiveStatus {
    checks: CheckStatusSummary | null;
    reviewers: PrReviewerLike[] | null;
}

/** Cache key for a PR's live status, by the workspace's origin and the PR number. */
export function prLiveStatusKey(repo: RepoData, number: string | number): string {
    return `pr-status:${resolveRepoOriginScope(repo).originId}:${number}`;
}

/**
 * Loads a PR's checks and reviewers through PullRequestService (same calls
 * for GitHub and Azure DevOps). Each part is best-effort: a failed read is null.
 */
export async function loadPrLiveStatus(repo: RepoData, number: string | number): Promise<PrLiveStatus> {
    const { originId, workspaceId } = resolveRepoOriginScope(repo);
    const prs = prReads(getCocClientForWorkspace(getWorkspaceSelectionId(repo.workspace)));
    const prId = String(number);
    const [checks, reviewers] = await Promise.all([
        (async () => prs.getChecksForOrigin(originId, prId, { workspaceId }))().catch(() => null),
        (async () => prs.getReviewersForOrigin(originId, prId, { workspaceId }))().catch(() => null),
    ]);
    const rows = checks ? buildCheckRowsFromChecks((checks.checks ?? []) as PullRequestCheck[]) : null;
    return {
        checks: rows ? summarizeCheckRows(rows) : null,
        reviewers: reviewers ? (reviewers.reviewers ?? []) as PrReviewerLike[] : null,
    };
}
