// Generates golden.json from the TypeScript this Rust port replaced
// (`CodexSDKService.normalizeCodexToolItem`, `isTerminalCodexToolItem`,
// `emitCodexTodoList` in packages/coc-agent-sdk/src/codex-sdk-service.ts and
// `serializeToolResultWithImages` in tool-result-images.ts, at 3c412c5d):
//   build packages/coc-agent-sdk at that commit, then
//   node generate-golden.cjs golden.json <that>/packages/coc-agent-sdk/dist
// For each scenarios.json item the golden records, per phase (started and
// completed), the normalized tool call (`null` when the item is not one,
// `threw` when the TypeScript threw), whether the item is terminal and the
// todo entries `emitCodexTodoList` would report. The file-change diff
// tracker is a stub that answers `{ enriched: true, changes }`. For each
// result it records `serializeToolResultWithImages`. Replayed by
// rust/core/src/codex/items/tests.rs and coc-agent-sdk's
// test/ai/codex-items-native.test.ts.
'use strict';
const fs = require('fs');
const path = require('path');

const [out, dist] = process.argv.slice(2);
const { CodexSDKService } = require(path.resolve(dist, 'codex-sdk-service.js'));
const { serializeToolResultWithImages } = require(path.resolve(dist, 'tool-result-images.js'));
const scenarios = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));
const tracker = { enrichParameters: async changes => ({ enriched: true, changes }) };

function attempt(fn) {
    try { return fn(); } catch (error) { return { threw: String(error && error.message) }; }
}

async function attemptAsync(fn) {
    try { return await fn(); } catch (error) { return { threw: String(error && error.message) }; }
}

(async () => {
    const items = [];
    for (const item of scenarios.items) {
        const service = Object.create(CodexSDKService.prototype);
        service.codexTodoSnapshots = new Map();
        const normalize = phase => attemptAsync(async () => {
            const normalized = await service.normalizeCodexToolItem(item, phase, tracker);
            return normalized === undefined ? null : JSON.parse(JSON.stringify(normalized));
        });
        const todoList = attempt(() => !!(item.type && service.normalizeCodexItemType(item.type) === 'todolist'));
        const todo = attempt(() => {
            const events = [];
            service.emitCodexTodoList(item, { onToolEvent: event => events.push(event) }, new Map());
            return events.length ? events[0].parameters.items : null;
        });
        items.push({
            item,
            started: await normalize('started'),
            completed: await normalize('completed'),
            terminal: service.isTerminalCodexToolItem(item),
            todoList,
            todo,
        });
    }
    const results = scenarios.results.map(value => ({ value, serialized: serializeToolResultWithImages(value) ?? null }));
    fs.writeFileSync(out, JSON.stringify({ items, results }, null, 2) + '\n');
})();
