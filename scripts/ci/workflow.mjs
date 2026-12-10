// Reads CI workflows for the policy tests, as parsed YAML rather than text, so
// the tests pin behavior instead of formatting.
//
// `jobText` renders one job as YAML with every local composite action
// (`uses: ./.github/actions/<name>`) expanded in place, its inputs substituted,
// and every `scripts/ci/*.sh` a step runs appended after that step, so order
// checks ("A runs before B") see the commands that actually run.
import { readFileSync } from "node:fs";
import { dump, load } from "js-yaml";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

export function loadWorkflow(file = "ci.yml") {
    return load(read(`.github/workflows/${file}`));
}

export function loadAction(name) {
    return load(read(`.github/actions/${name}/action.yml`));
}

function substitute(value, inputs) {
    if (typeof value === "string") {
        return value.replace(/\$\{\{\s*inputs\.([\w-]+)\s*\}\}/g, (_, key) => inputs[key] ?? "");
    }
    if (Array.isArray(value)) return value.map((item) => substitute(item, inputs));
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, inputs)]));
    }
    return value;
}

/** A job's steps with local composite actions expanded in place. */
export function expandedSteps(job) {
    return (job.steps ?? []).flatMap((step) => {
        const local = /^\.\/\.github\/actions\/([\w-]+)$/.exec(step.uses ?? "");
        if (!local) return [step];
        const action = loadAction(local[1]);
        const inputs = Object.fromEntries(Object.entries(action.inputs ?? {}).map(([key, spec]) => [key, spec.default ?? ""]));
        Object.assign(inputs, step.with ?? {});
        return action.runs.steps.map((inner) => ({ ...substitute(inner, inputs), action: local[1] }));
    });
}

export function jobText(workflow, name) {
    const job = workflow.jobs[name];
    if (!job) throw new Error(`workflow has no job named ${name}`);
    const { steps: _steps, ...header } = job;
    const parts = [dump({ [name]: header }, { lineWidth: -1 })];
    for (const step of expandedSteps(job)) {
        parts.push(dump([step], { lineWidth: -1 }));
        for (const [, script] of (step.run ?? "").matchAll(/(scripts\/ci\/[\w-]+\.sh)/g)) {
            parts.push(read(script));
        }
    }
    return parts.join("\n");
}
