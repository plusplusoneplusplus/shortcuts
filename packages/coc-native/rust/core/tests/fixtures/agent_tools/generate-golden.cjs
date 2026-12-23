// Generates golden.json from the TypeScript tool runtime and dangerous-command
// guard that `core::agent_rules` (tools, guard) replaced
// (packages/coc/src/agents at commit 0489d247):
//   build packages/coc there (and its deps),
//   node generate-golden.cjs golden.json <that checkout>/packages/coc/dist/agents
// Each case is {op, args, answer} as in ../agent_rules; a missing answer is
// `undefined`: the value is not a tool result.
// tests/agent_rules.rs and test/agent-rules-boundary.test.ts replay it.
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2]);
const agents = path.resolve(process.argv[3]);
const { normalizeToolResult } = require(path.join(agents, 'llm-tools/coc-tool-runtime.js'));
const { screenDangerousCommand } = require(path.join(agents, 'dangerous-command-guard.js'));

const image = { type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' };
const results = [
    ...['success', 'failure', 'rejected', 'denied', 'timeout', 'other', ''].map(resultType => ({ textResultForLlm: 'é "x"\n', resultType })),
    { textResultForLlm: '', resultType: 'success', error: 'boom' }, { textResultForLlm: 'x', resultType: 'success', error: '' },
    { textResultForLlm: 'x', resultType: 'success', error: null }, { textResultForLlm: 'x', resultType: 'success', error: { a: 1 } },
    ...[
        [], [image], [image, { ...image, data: 'QUJD', mimeType: 'image/svg+xml', extra: 1 }], null, {}, 'x', [null], [{ ...image, type: 'file' }],
        [image, { ...image, data: '' }], [{ ...image, data: '====' }], [{ ...image, data: 'a===' }], [{ ...image, data: 'a b=' }], [{ ...image, data: 'QUJD\n' }],
        [{ ...image, data: 5 }], [{ ...image, mimeType: 'text/plain' }], [{ type: 'image', data: 'QUJD' }], [{ ...image, mimeType: 'image/' }],
    ].flatMap(binaryResultsForLlm => ['success', 'failure'].map(resultType => ({ textResultForLlm: 'shot', resultType, binaryResultsForLlm }))),
];
const others = [{}, [], [1], { textResultForLlm: 'x' }, { resultType: 'success' }, { textResultForLlm: 1, resultType: 'success' }, { textResultForLlm: 'x', resultType: null }];

(async () => {
    const cases = [
        ...results.map(args => ({ op: 'tool.result', args, answer: normalizeToolResult(args) })),
        ...others.map(args => ({ op: 'tool.result', args })),
    ];
    const match = { ruleId: 'rm-root', description: 'recursive delete', matchedSegment: 'rm -rf / é' };
    for (const answer of ['approve-once', 'approve-session', 'deny', 'error', undefined]) {
        let audit;
        const guard = {
            enabled: true, reportDecision: record => { audit = record.decision; },
            ...(answer ? { requestApproval: async () => { if (answer === 'error') throw new Error('x'); return answer; } } : {}),
        };
        const result = await screenDangerousCommand('Bash', { command: 'ls' }, guard, { matcher: () => ({ matched: true, ...match }) });
        cases.push({ op: 'guard.verdict', args: { match, answer }, answer: { result, audit } });
    }
    fs.writeFileSync(out, `[\n${cases.map(c => JSON.stringify(c)).join(',\n')}\n]\n`);
    console.log(`${cases.length} cases`);
})();
