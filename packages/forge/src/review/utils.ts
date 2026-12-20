import { randomUUID } from 'node:crypto';
import type {
    ReviewComment,
    ReviewStats,
    ReviewSeverity,
    ReviewCategory,
    ReviewAssessment,
    ReviewResult,
    ReviewAuthor,
    LineRange,
} from './types';
import type { DiffSource } from '../diff/types';
import { forgeReviewAssessment, forgeReviewStats } from '@plusplusoneplusplus/coc-native';
import type { BaseAnchorData } from '@plusplusoneplusplus/coc-native';

// ── Comment creation ─────────────────────────────────────────

/**
 * Fields required to create a new ReviewComment.
 * `id`, `createdAt`, and `updatedAt` are auto-generated.
 */
export interface CreateReviewCommentInput {
    filePath: string;
    severity: ReviewSeverity;
    category: ReviewCategory;
    description: string;
    author: ReviewAuthor;
    rule?: string;
    ruleFile?: string;
    suggestion?: string;
    explanation?: string;
    codeSnippet?: string;
    lineRange?: LineRange;
    anchor?: BaseAnchorData;
}

/**
 * Create a new `ReviewComment` with auto-generated id and timestamps.
 */
export function createReviewComment(input: CreateReviewCommentInput): ReviewComment {
    const now = new Date().toISOString();
    return {
        id: randomUUID(),
        filePath: input.filePath,
        severity: input.severity,
        category: input.category,
        description: input.description,
        author: input.author,
        rule: input.rule,
        ruleFile: input.ruleFile,
        suggestion: input.suggestion,
        explanation: input.explanation,
        codeSnippet: input.codeSnippet,
        lineRange: input.lineRange,
        anchor: input.anchor,
        createdAt: now,
        updatedAt: now,
    };
}

// ── Stats computation ────────────────────────────────────────

export function computeReviewStats(comments: readonly ReviewComment[]): ReviewStats {
    return forgeReviewStats(comments as unknown as Record<string, unknown>[]);
}

// ── Assessment ───────────────────────────────────────────────

/**
 * Derive the overall assessment from review stats.
 *
 * - `fail`            — any errors
 * - `needs-attention`  — any warnings (no errors)
 * - `pass`            — only info/suggestion or no comments
 */
export function deriveAssessment(stats: ReviewStats): ReviewAssessment {
    return forgeReviewAssessment(stats.bySeverity.error, stats.bySeverity.warning);
}

// ── Result builder ───────────────────────────────────────────

export function buildReviewResult(
    source: DiffSource,
    comments: ReviewComment[],
    startedAt: string,
    summaryText?: string,
): ReviewResult {
    const stats = computeReviewStats(comments);
    return {
        source,
        comments,
        stats,
        assessment: deriveAssessment(stats),
        summaryText,
        startedAt,
        completedAt: new Date().toISOString(),
    };
}

/**
 * Merge multiple review results into one.
 * Useful for combining AI and human review results.
 */
export function mergeReviewResults(
    source: DiffSource,
    results: readonly ReviewResult[],
    summaryText?: string,
): ReviewResult {
    const allComments = results.flatMap(r => r.comments);
    const earliest = results.reduce(
        (min, r) => (r.startedAt < min ? r.startedAt : min),
        results[0]?.startedAt ?? new Date().toISOString(),
    );
    return buildReviewResult(source, allComments, earliest, summaryText);
}

// ── Filtering helpers ────────────────────────────────────────

export function filterBySeverity(
    comments: readonly ReviewComment[],
    severities: readonly ReviewSeverity[],
): ReviewComment[] {
    const set = new Set(severities);
    return comments.filter(c => set.has(c.severity));
}

export function filterByCategory(
    comments: readonly ReviewComment[],
    categories: readonly ReviewCategory[],
): ReviewComment[] {
    const set = new Set(categories);
    return comments.filter(c => set.has(c.category));
}

export function filterByFile(
    comments: readonly ReviewComment[],
    filePaths: readonly string[],
): ReviewComment[] {
    const set = new Set(filePaths);
    return comments.filter(c => set.has(c.filePath));
}

export function groupByFile(
    comments: readonly ReviewComment[],
): Map<string, ReviewComment[]> {
    const map = new Map<string, ReviewComment[]>();
    for (const c of comments) {
        let group = map.get(c.filePath);
        if (!group) {
            group = [];
            map.set(c.filePath, group);
        }
        group.push(c);
    }
    return map;
}
