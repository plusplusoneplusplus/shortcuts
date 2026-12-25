/**
 * A made-up AI model for Quick Ask, which the scripted Copilot CLI answers with
 * (FAKE_COPILOT_ANSWERS). Appends what it is asked, one JSON line each, to the
 * file SIDE_NOTE_ASKED; `GATE` in a prompt makes it wait until that file's
 * `.open` neighbour exists.
 */
'use strict';
const fs = require('fs');

module.exports = async (prompt, model, attachments) => {
    const file = process.env.SIDE_NOTE_ASKED;
    const images = attachments.map(({ path, displayName }) => ({ displayName, bytes: fs.readFileSync(path, 'base64') }));
    fs.appendFileSync(file, `${JSON.stringify({ prompt, model, images })}\n`);
    while (prompt.includes('GATE') && !fs.existsSync(`${file}.open`)) {await new Promise(resolve => setTimeout(resolve, 20));}
    if (prompt.includes('NO ANSWER')) {return { error: 'The model said no' };}
    return { text: prompt.includes('EMPTY ANSWER') ? '' : 'Because "so" \u2028 😀' };
};
