import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { renderAgentContractTypes } from '../scripts/agent-contract-types.mjs';

describe('agent SDK generated contracts', () => {
    it('matches the generated Rust bindings', () => {
        const bindings = fs.readFileSync(path.join(__dirname, '../src/native-bindings.ts'), 'utf8');
        const generated = fs.readFileSync(path.join(__dirname, '../../coc-agent-sdk/src/generated-agent-contract.ts'), 'utf8');
        expect(generated).toBe(renderAgentContractTypes(bindings));
    });

    it('fails when a Rust contract is missing', () => {
        const bindings = fs.readFileSync(path.join(__dirname, '../src/native-bindings.ts'), 'utf8');
        expect(() => renderAgentContractTypes(bindings.replace('interface TokenUsage', 'interface MissingTokenUsage')))
            .toThrow('Rust bindings omitted agent contract type TokenUsage');
        expect(() => renderAgentContractTypes(bindings.replace('enum AgentToolEventKind', 'enum MissingToolEventKind')))
            .toThrow('Rust bindings omitted agent contract string enum AgentToolEventKind');
    });

    it('keeps partial usage in sync with all usage fields', () => {
        const bindings = fs.readFileSync(path.join(__dirname, '../src/native-bindings.ts'), 'utf8');
        const source = ts.createSourceFile('native-bindings.ts', bindings, ts.ScriptTarget.Latest, true);
        const fields = (name: string) => {
            const declaration = source.statements.find(
                node => ts.isInterfaceDeclaration(node) && node.name.text === name,
            );
            if (!declaration || !ts.isInterfaceDeclaration(declaration)) throw new Error(`Missing ${name}`);
            return declaration.members.map(member => {
                if (!ts.isPropertySignature(member) || !member.type) throw new Error(`Invalid ${name} field`);
                if (name === 'PartialTokenUsage') expect(member.questionToken).toBeDefined();
                return [member.name.getText(source), member.type.getText(source)];
            });
        };
        expect(fields('PartialTokenUsage')).toEqual(fields('TokenUsage'));
        expect(renderAgentContractTypes(bindings)).toContain('contextUsage?: Partial<TokenUsage>');
    });

    it('preserves the SDK data contracts', () => {
        const fixture = path.join(__dirname, 'fixtures/agent-contract-compatibility.ts');
        const program = ts.createProgram([fixture], {
            noEmit: true, strict: true, skipLibCheck: true, types: [],
        });
        expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')))
            .toEqual([]);
    });
});
