// GitHub's macOS pool runs out of capacity: a macOS job can queue for ~15
// minutes and then be cancelled before any runner picks it up. Such a leg is
// "stranded": it says nothing about the code. This reads a run's jobs
// (`GET /repos/{repo}/actions/runs/{id}/jobs?filter=latest`, as an array or
// one JSON object per line) and tells which jobs only failed that way.
//
//   node scripts/ci/stranded.mjs needs <jobs>
//     The JSON array of job ids whose every unsuccessful leg was stranded.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** A macOS leg that GitHub cancelled before any runner took it. */
export function isStranded(job) {
    return job.conclusion === "cancelled"
        && !job.runner_name
        && (job.labels ?? []).some((label) => label.startsWith("macos"));
}

/** The workflow job id a leg belongs to: "coc-native (macos-15)" is "coc-native". */
export function jobId(job) {
    return job.name.replace(/ \(.*\)$/, "");
}

/** The jobs that run only on the macOS addon, so skip when it was stranded. */
export const MACOS_CONSUMERS = ["coc-desktop-test-macos", "coc-test-macos", "forge-test-macos"];

/**
 * Job ids with at least one stranded leg and no other unsuccessful leg. A
 * stranded macOS addon (coc-native-macos) or coc-server (coc-server-macos) also
 * covers their consumers, which were skipped for want of it.
 */
export function strandedJobs(jobs) {
    const bad = new Map();
    for (const job of jobs) {
        if (job.conclusion === "success" || job.conclusion === "skipped") continue;
        const id = jobId(job);
        bad.set(id, (bad.get(id) ?? true) && isStranded(job));
    }
    const stranded = [...bad].filter(([, isIt]) => isIt).map(([id]) => id);
    if (stranded.includes("coc-native-macos") || stranded.includes("coc-server-macos")) stranded.push(...MACOS_CONSUMERS);
    return [...new Set(stranded)].sort();
}

export function parseJobs(text) {
    const trimmed = text.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) return JSON.parse(trimmed);
    return trimmed.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function main([mode, file]) {
    const jobs = parseJobs(readFileSync(file, "utf8"));
    if (mode === "needs") {
        console.log(JSON.stringify(strandedJobs(jobs)));
        return 0;
    }
    console.error("usage: stranded.mjs needs <jobs>");
    return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = main(process.argv.slice(2));
}
