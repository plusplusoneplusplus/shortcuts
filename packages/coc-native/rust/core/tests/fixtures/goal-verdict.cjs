// `/goal` for the scripted CLIs: what a check is answered, and a round's own words.
'use strict';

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

/** The condition of a goal's first round, which picks the script; any other line as it is. */
const withoutGoal = line => line.replace(/^Goal mode: .* Condition: /, '');

module.exports = { goalVerdict, withoutGoal };
