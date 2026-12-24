// Cancels a pull request's unfinished CI runs.
//
// ci.yml gives each pull request commit its own concurrency group, so a new push
// starts at once instead of waiting for the run it replaces. Before that, the
// replaced run held the group until its gate job (`ci`, if: always()) had run,
// and after a cancel that job still waits for a free runner: up to several
// minutes in which the new run stayed pending. Instead, the new run cancels its
// older siblings here, and ci-cancel-closed-pr.yml cancels them all on close.
//
// A cancelled run still runs its gate, which then fails, so a cancelled run
// never reports a passing (or skipped) `ci` check.
//
//   node scripts/ci/cancel-runs.mjs <pr-number> <head-repo> [<before-run-id>]
//     Cancels runs of ci.yml for that pull request that have not completed,
//     only those older than <before-run-id> when given. Best effort: a token
//     without actions: write (a fork's pull request) only logs a warning.
import { pathToFileURL } from "node:url";

/** The ids of the runs to cancel, oldest first. */
export function runsToCancel(runs, { pr, headRepo, before }) {
    return runs
        .filter((run) => run.event === "pull_request" && run.status !== "completed")
        .filter((run) => run.pull_requests?.length
            ? run.pull_requests.some((pull) => pull.number === pr)
            // GitHub lists no pull request for a fork's runs: match the fork.
            : run.head_repository?.full_name === headRepo)
        .filter((run) => before === undefined || run.id < before)
        .map((run) => run.id)
        .sort((a, b) => a - b);
}

async function api(method, path) {
    const response = await fetch(`${process.env.GITHUB_API_URL ?? "https://api.github.com"}/${path}`, {
        method,
        headers: {
            authorization: `Bearer ${process.env.GH_TOKEN}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
        },
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return response.status === 204 || response.status === 202 ? null : response.json();
}

async function main([pr, headRepo, before]) {
    const repo = process.env.GITHUB_REPOSITORY;
    const branch = process.env.HEAD_REF;
    const query = new URLSearchParams({ event: "pull_request", branch, per_page: "100" });
    const { workflow_runs: runs } = await api("GET", `repos/${repo}/actions/workflows/ci.yml/runs?${query}`);
    const ids = runsToCancel(runs, { pr: Number(pr), headRepo, before: before ? Number(before) : undefined });
    for (const id of ids) {
        try {
            await api("POST", `repos/${repo}/actions/runs/${id}/cancel`);
            console.log(`Cancelled run ${id}`);
        } catch (error) {
            // 409: it finished in the meantime.
            console.log(`::warning::Could not cancel run ${id}: ${error.message}`);
        }
    }
    if (ids.length === 0) console.log("No older run to cancel");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2)).catch((error) => {
        console.log(`::warning::Could not cancel older runs: ${error.message}`);
    });
}
