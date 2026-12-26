// What the scripted CLIs share. Their answers in the loops CoC runs: `/goal`
// checks and Ralph runs. FAKE_GIT_LOG names a file that gets, from every CLI
// that starts, the settings its Git has from the environment, as a JSON line.
'use strict';

if (process.env.FAKE_GIT_LOG) {
    const settings = Array.from({ length: Number(process.env.GIT_CONFIG_COUNT ?? 0) }, (_, at) => [process.env[`GIT_CONFIG_KEY_${at}`], process.env[`GIT_CONFIG_VALUE_${at}`]]);
    require('fs').appendFileSync(process.env.FAKE_GIT_LOG, `${JSON.stringify(settings)}\n`);
}

/**
 * What a `/goal` check is answered (undefined for any other prompt), by its
 * condition: `never` is impossible, `mumble` gets no verdict at first, `break`
 * fails, `slow` waits; the rest is met in the second round.
 */
function goalVerdict(prompt) {
    if (!prompt.startsWith('You check whether an AI coding agent has met a goal.')) {return undefined;}
    const condition = prompt.split('Goal condition:\n')[1].split('\n')[0];
    if (condition.includes('slow')) {return 'please wait';}
    if (condition.includes('break')) {return 'please fail';}
    if (condition.includes('never')) {return '{"verdict": "impossible", "reason": "It can not be."}';}
    if (prompt.includes('### Round 2')) {return '```json\n{"verdict": "met", "reason": "That is so."}\n```';}
    return condition.includes('mumble') ? 'Hard to say.' : '{"verdict": "not_met", "reason": "Show more."}';
}

/**
 * The answer in a Ralph run (undefined for any other prompt), by its goal.
 * The first iteration of a loop wants another and the second is done, or the
 * first asks a question for `unclear`, breaks for `broken` and waits for
 * `endless`. The final check finds nothing, but for `gap` a gap after the
 * first loop, for `garbled` it gives no result until it is told so, for
 * `mangled` it gives one that is no JSON, and for `patient` it waits.
 */
function ralphReply(prompt) {
    const checked = result => `RALPH_FINAL_CHECK_RESULT\n\`\`\`json\n${JSON.stringify({ marker: 'RALPH_FINAL_CHECK_RESULT', ...result })}\n\`\`\``;
    const clean = checked({ hasGaps: false, summary: 'It is all there.', gaps: [] });
    if (prompt.includes('<coc-ralph-instructions>')) {
        const goal = prompt.split('<goal>')[1] ?? '';
        if (goal.includes('broken')) {return 'please fail';}
        if (goal.includes('endless')) {return 'please wait';}
        if (goal.includes('unclear') && !prompt.includes('Red, please')) {
            return `RALPH_NEEDS_INPUT\n\`\`\`json\n${JSON.stringify({ context: 'Two ways.', questions: [{ question: 'Which color?', type: 'text', recommendation: 'Blue' }] })}\n\`\`\``;
        }
        return /Iteration 1 of/.test(prompt) ? 'Did half.\n\nRALPH_NEXT' : 'All done.\n\nRALPH_COMPLETE';
    }
    if (prompt.includes('Your previous response did not contain a parseable RALPH_FINAL_CHECK_RESULT')) {return clean;}
    if (prompt.includes('Regardless of which tools, subagents, or skills you used during evaluation')) {
        const goal = prompt.split('Original goal:\n')[1].split('\n')[0];
        if (goal.includes('garbled')) {return 'Looks good.';}
        if (goal.includes('mangled')) {return 'RALPH_FINAL_CHECK_RESULT\n```json\n{"marker": "RALPH_FINAL_CHECK_RESULT", "hasGaps": no}\n```';}
        if (goal.includes('patient')) {return 'please wait';}
        return goal.includes('gap') && prompt.includes('Loop just completed: 1 ')
            ? checked({ hasGaps: true, summary: 'One is open.', gaps: [{ id: 'GAP-01', title: 'No proof', evidence: 'None.', recommendedAction: 'Prove it.' }], gapFixGoal: 'Prove it.' })
            : clean;
    }
    if (prompt.startsWith('Submit the commits produced by Ralph session') || prompt.includes('\nSubmit the commits produced by Ralph session')) {
        return `RALPH_SUBMIT_RESULT\n\`\`\`json\n${JSON.stringify({ status: 'submitted', prUrl: 'https://github.com/a/b/pull/1', prNumber: 1, commitShas: ['abc1234'] })}\n\`\`\``;
    }
    // The interview about a run's goal.
    if (prompt.endsWith('write the goal')) {return 'Here it is.\n\n## Goal\nSay hello.\n\n## Notes\nNone.';}
    return undefined;
}

/** What a loop's prompt is answered; undefined for any other prompt. */
const loopReply = prompt => goalVerdict(prompt) ?? ralphReply(prompt);

/** The condition of a goal's first round, which picks the script; any other line as it is. */
const withoutGoal = line => line.replace(/^Goal mode: .* Condition: /, '');

module.exports = { loopReply, withoutGoal };
