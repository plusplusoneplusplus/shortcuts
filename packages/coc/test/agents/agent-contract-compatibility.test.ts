import path from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('preserves the SDK data contracts', () => {
    const fixture = path.join(__dirname, 'fixtures/agent-contract-compatibility.ts');
    const program = ts.createProgram([fixture], {
        noEmit: true, strict: true, skipLibCheck: true, types: [],
    });
    expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')))
        .toEqual([]);
});
