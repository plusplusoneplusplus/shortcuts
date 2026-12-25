/**
 * The log of a run of comment calls as its snapshot keeps it: one line for each
 * call, with what is stored after it only where that changed. A step is
 * `<request>\n<status> <answer>\n<stored>`; page comments start at the answer's status.
 */
export function snapshotSteps(log: string[], callLines = 2): string[] {
    let last = '';
    return log.map(step => {
        const lines = step.split('\n').map(line => line.trim());
        const stored = lines.slice(callLines).join(' ');
        const same = stored === last;
        last = stored;
        return [...lines.slice(0, callLines), same ? '(nothing stored)' : stored].join(' | ');
    });
}
