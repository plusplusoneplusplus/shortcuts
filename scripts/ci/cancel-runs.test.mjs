import assert from "node:assert/strict";
import test from "node:test";
import { runsToCancel } from "./cancel-runs.mjs";

const run = (id, { status = "in_progress", pr = 7, repo = "o/r", event = "pull_request" } = {}) => ({
    id, status, event,
    pull_requests: pr === null ? [] : [{ number: pr }],
    head_repository: { full_name: repo },
});

test("cancels the pull request's unfinished runs older than the current one", () => {
    const runs = [run(5), run(3, { status: "queued" }), run(4, { status: "completed" }), run(9), run(2, { pr: 8 })];
    assert.deepEqual(runsToCancel(runs, { pr: 7, headRepo: "o/r", before: 9 }), [3, 5],
        "never the current run, a newer one, a finished one or another pull request's");
});

test("on close every unfinished run goes", () => {
    assert.deepEqual(runsToCancel([run(9), run(5, { status: "waiting" })], { pr: 7, headRepo: "o/r" }), [5, 9]);
});

test("a fork's runs list no pull request, so they match by the fork's repository", () => {
    const runs = [run(3, { pr: null, repo: "fork/r" }), run(4, { pr: null, repo: "other/r" })];
    assert.deepEqual(runsToCancel(runs, { pr: 7, headRepo: "fork/r", before: 10 }), [3]);
});

test("push, schedule and dispatch runs are never cancelled", () => {
    assert.deepEqual(runsToCancel([run(3, { event: "push" }), run(4, { event: "workflow_dispatch" })], { pr: 7, headRepo: "o/r" }), []);
});
