import assert from "node:assert/strict";
import test from "node:test";
import { WARM_TITLE, decide, isActiveWarmRun } from "./warm-main.mjs";

const run = (id, { status = "in_progress", event = "workflow_dispatch", title = `${WARM_TITLE} (abc)` } = {}) =>
    ({ id, status, event, display_title: title });

test("only unfinished warm runs count, not full runs, nightly runs or finished ones", () => {
    assert.equal(isActiveWarmRun(run(1)), true);
    assert.equal(isActiveWarmRun(run(2, { status: "queued" })), true);
    assert.equal(isActiveWarmRun(run(3, { status: "completed" })), false);
    assert.equal(isActiveWarmRun(run(4, { title: "CI" })), false, "a full run on main");
    assert.equal(isActiveWarmRun(run(5, { event: "schedule" })), false);
});

test("with no warm run left, a push starts one", () => {
    assert.equal(decide([], new Map()), "dispatch");
    assert.equal(decide([run(1)], new Map([[1, "completed"]])), "dispatch",
        "a run whose redispatch job ended has already decided, for an older main");
});

test("a warm run that has yet to reach its redispatch job starts the next one itself", () => {
    assert.equal(decide([run(1)], new Map()), "covered", "GitHub lists the job only once it is queued");
    assert.equal(decide([run(1)], new Map([[1, "queued"]])), "covered");
});

test("while a redispatch job runs, the push waits to see what it did", () => {
    assert.equal(decide([run(1)], new Map([[1, "in_progress"]])), "wait");
    assert.equal(decide([run(1), run(2)], new Map([[1, "in_progress"]])), "covered");
});
