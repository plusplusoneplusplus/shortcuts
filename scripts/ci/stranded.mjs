// GitHub's macOS pool runs out of capacity: a macOS job can queue for ~15
// minutes and then be cancelled before any runner picks it up. Such a leg is
// "stranded": it says nothing about the code. This reads a run's jobs
// (`GET /repos/{repo}/actions/runs/{id}/jobs?filter=latest`, as an array or
// one JSON object per line) and tells which jobs only failed that way.
//
//   node scripts/ci/stranded.mjs needs <jobs>
//     The JSON array of job ids whose every unsuccessful leg was stranded.
//   node scripts/ci/stranded.mjs native <jobs> <exclude> <coc-test-exclude>
//     For the jobs downstream of coc-native: the two matrix excludes, plus
//     macOS when its addon leg was stranded (as `key=value` output lines).
//     Exits 1 when coc-native failed for any other reason.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MACOS = { os: "macos-15" };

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
 * stranded macOS addon (coc-native-macos) also covers its consumers, which
 * were skipped for want of it.
 */
export function strandedJobs(jobs) {
    const bad = new Map();
    for (const job of jobs) {
        if (job.conclusion === "success" || job.conclusion === "skipped") continue;
        const id = jobId(job);
        bad.set(id, (bad.get(id) ?? true) && isStranded(job));
    }
    const stranded = [...bad].filter(([, isIt]) => isIt).map(([id]) => id);
    if (stranded.includes("coc-native-macos")) stranded.push(...MACOS_CONSUMERS);
    return [...new Set(stranded)].sort();
}

/**
 * The matrix excludes for coc-native's consumers, or null when coc-native
 * failed for real. A stranded macOS addon leg drops macOS from them, so the
 * Linux and Windows suites still run.
 */
export function nativeExcludes(jobs, exclude, cocTestExclude) {
    const legs = jobs.filter((job) => jobId(job) === "coc-native");
    const bad = legs.filter((job) => job.conclusion !== "success");
    if (!bad.every(isStranded)) return null;
    const drop = (list) => (bad.length && !list.some((entry) => entry.os === MACOS.os) ? [...list, MACOS] : list);
    return { exclude: drop(exclude), coc_test_exclude: drop(cocTestExclude), macos_stranded: bad.length > 0 };
}

export function parseJobs(text) {
    const trimmed = text.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) return JSON.parse(trimmed);
    return trimmed.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function main([mode, file, ...rest]) {
    const jobs = parseJobs(readFileSync(file, "utf8"));
    if (mode === "needs") {
        console.log(JSON.stringify(strandedJobs(jobs)));
        return 0;
    }
    if (mode === "native") {
        const result = nativeExcludes(jobs, JSON.parse(rest[0] || "[]"), JSON.parse(rest[1] || "[]"));
        if (!result) {
            console.error("coc-native failed; its consumers cannot run.");
            return 1;
        }
        for (const [key, value] of Object.entries(result)) console.log(`${key}=${JSON.stringify(value)}`);
        return 0;
    }
    console.error("usage: stranded.mjs needs <jobs> | native <jobs> <exclude> <coc-test-exclude>");
    return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = main(process.argv.slice(2));
}
