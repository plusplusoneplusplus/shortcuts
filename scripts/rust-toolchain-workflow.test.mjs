import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

// rust-toolchain.toml pins the Rust release for local builds and for every
// cargo call CI makes from the repo root. Each workflow's rust-toolchain step
// must install that same release, or rustup would download it a second time
// and the step's components and targets would go to the wrong toolchain.
const root = new URL("../", import.meta.url);
const pin = readFileSync(new URL("rust-toolchain.toml", root), "utf8").match(/^channel = "([^"]+)"$/m)?.[1];

test("rust-toolchain.toml pins an exact release", () => {
    assert.match(pin ?? "", /^\d+\.\d+\.\d+$/, "channel must be an exact version such as 1.100.1, not stable");
});

test("every workflow and shared action installs the pinned Rust release", () => {
    const dir = new URL(".github/workflows/", root);
    const actions = new URL(".github/actions/", root);
    const files = [
        ...readdirSync(dir).filter((f) => f.endsWith(".yml")).map((f) => [f, new URL(f, dir)]),
        ...readdirSync(actions).map((name) => [`${name}/action.yml`, new URL(`${name}/action.yml`, actions)]),
    ];
    let steps = 0;
    for (const [file, url] of files) {
        const lines = readFileSync(url, "utf8").split("\n");
        lines.forEach((line, i) => {
            const uses = line.match(/uses: dtolnay\/rust-toolchain@(\S+)/);
            if (!uses) return;
            steps++;
            assert.equal(uses[1], "master", `${file}:${i + 1}: use @master with toolchain: ${pin}, not @${uses[1]}`);
            const block = lines.slice(i + 1, i + 6).join("\n");
            const toolchain = block.match(/^\s+toolchain: (\S+)/m)?.[1];
            assert.equal(toolchain, pin, `${file}:${i + 1}: toolchain must be ${pin} (rust-toolchain.toml)`);
        });
    }
    assert.ok(steps > 0, "expected rust-toolchain steps in the workflows");
});
