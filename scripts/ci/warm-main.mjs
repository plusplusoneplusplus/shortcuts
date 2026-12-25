// Starts the warm CI runs on main (ci.yml with inputs.warm), at most one at a
// time, so the commits merged while one runs get no run instead of a cancelled
// one: GitHub cancels a job that waits in a concurrency group when a newer one
// joins it, and a run with a cancelled job shows as a red mark on its commit.
//
//   node scripts/ci/warm-main.mjs start
//     From warm-main.yml, on a push to main: starts a warm run unless one is
//     running or waiting that has yet to reach its redispatch job, which then
//     starts the next one itself.
//   node scripts/ci/warm-main.mjs next <sha>
//     From ci.yml's redispatch job, at the end of the warm run of <sha>, also
//     after a failure or a cancel: starts a warm run when main has moved past
//     <sha>, and nothing when it has not, so it cannot loop.
//
// A redispatch job that is running has not yet said whether it starts one, so
// `start` waits for it to end and then looks again.
import { pathToFileURL } from "node:url";

/** The title ci.yml's run-name gives a warm run. */
export const WARM_TITLE = "Warm main caches";
const ACTIVE = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

export function isActiveWarmRun(run) {
    return run.event === "workflow_dispatch" && ACTIVE.has(run.status)
        && typeof run.display_title === "string" && run.display_title.startsWith(WARM_TITLE);
}

/**
 * What a push to main does, given the active warm runs other than the caller's
 * own and the status of each one's redispatch job (undefined before GitHub
 * lists it): "covered" when one will start the next run, "wait" while one's
 * redispatch job runs, and "dispatch" when none is left.
 */
export function decide(runs, redispatchStatus) {
    let waiting = false;
    for (const run of runs) {
        const status = redispatchStatus.get(run.id);
        if (status === "completed") continue;
        if (status === "in_progress") {
            waiting = true;
            continue;
        }
        return "covered";
    }
    return waiting ? "wait" : "dispatch";
}

async function api(method, path, body) {
    const response = await fetch(`${process.env.GITHUB_API_URL ?? "https://api.github.com"}/${path}`, {
        method,
        headers: {
            authorization: `Bearer ${process.env.GH_TOKEN}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return response.status === 204 || response.status === 202 ? null : response.json();
}

async function activeWarmRuns(repo, self) {
    const query = new URLSearchParams({ event: "workflow_dispatch", branch: "main", per_page: "100" });
    const { workflow_runs: runs } = await api("GET", `repos/${repo}/actions/workflows/ci.yml/runs?${query}`);
    const active = runs.filter((run) => isActiveWarmRun(run) && run.id !== self);
    const statuses = new Map();
    for (const run of active) {
        const { jobs } = await api("GET", `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
        statuses.set(run.id, jobs.find((job) => job.name === "redispatch")?.status);
    }
    return { active, statuses };
}

async function dispatch(repo) {
    await api("POST", `repos/${repo}/actions/workflows/ci.yml/dispatches`, { ref: "main", inputs: { warm: "true" } });
    console.log("Started a warm run on main");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main([mode, sha]) {
    const repo = process.env.GITHUB_REPOSITORY;
    const self = Number(process.env.GITHUB_RUN_ID);
    if (mode === "next") {
        const { sha: head } = await api("GET", `repos/${repo}/commits/main`);
        if (head === sha) {
            console.log(`main is still at ${sha}: nothing to warm`);
            return;
        }
        console.log(`main moved from ${sha} to ${head}`);
    } else if (mode !== "start") {
        throw new Error(`usage: warm-main.mjs start | next <sha>, got ${mode}`);
    }
    // A redispatch job takes seconds; ten minutes means something is wrong, and
    // a second warm run then beats main going cold.
    for (let tries = 0; tries < 60; tries += 1) {
        const { active, statuses } = await activeWarmRuns(repo, self);
        const next = decide(active, statuses);
        if (next === "covered") {
            console.log(`Warm run ${active.map((run) => run.id).join(", ")} starts the next one when it ends`);
            return;
        }
        if (next === "dispatch") return dispatch(repo);
        console.log("A warm run is deciding whether to start the next one; looking again in 10 s");
        await sleep(10_000);
    }
    console.log("::warning::A redispatch job ran for 10 minutes; starting a warm run anyway");
    await dispatch(repo);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2)).catch((error) => {
        console.log(`::error::${error.message}`);
        process.exitCode = 1;
    });
}
