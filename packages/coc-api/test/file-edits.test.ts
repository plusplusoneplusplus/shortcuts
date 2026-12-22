import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { MessageSchema } from '../src/gen/coc/v1/chat_pb';
import { fileEditsOf } from '../src/file-edits';
import { limitToolOutputs, listedMessage } from '../src/tool-output';

const edits = (input: unknown, maxBytes = 32_768) => fileEditsOf(JSON.stringify(input), maxBytes).map(({ path, diff }) => ({ path, diff }));

describe('fileEditsOf', () => {
    it('shows a replacement with the lines around it, under each provider\'s field names', () => {
        const diff = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n';
        expect(edits({ file_path: '/r/a.ts', old_string: 'a\nb\nc', new_string: 'a\nB\nc' })).toEqual([{ path: '/r/a.ts', diff }]);
        expect(edits({ path: 'a.ts', old_str: 'a\nb\nc\n', new_str: 'a\nB\nc\n' })).toEqual([{ path: 'a.ts', diff }]);
        expect(edits({ filePath: 'a.ts', oldString: 'a\nb\nc', newString: 'a\nB\nc' })).toEqual([{ path: 'a.ts', diff }]);
    });

    it('keeps three lines of context', () => {
        const shared = [1, 2, 3, 4, 5].join('\n');
        expect(edits({ path: 'a', old_str: `${shared}\nold\n${shared}`, new_str: `${shared}\nnew\n${shared}` })[0].diff)
            .toBe('@@ -1,7 +1,7 @@\n 3\n 4\n 5\n-old\n+new\n 1\n 2\n 3\n');
    });

    it('makes one hunk per edit, and drops edits that change nothing', () => {
        expect(edits({ file_path: 'f', edits: [
            { old_string: 'a', new_string: 'b' }, { old_string: 'x', new_string: 'x' }, { old_string: 'c', new_string: '' },
        ] })).toEqual([{ path: 'f', diff: '@@ -1,1 +1,1 @@\n-a\n+b\n@@ -1,1 +0,0 @@\n-c\n' }]);
    });

    it('shows a whole new file as added', () => {
        expect(edits({ file_path: 'n.md', content: '# Title\n\nbody\n' })).toEqual([{ path: 'n.md', diff: '@@ -0,0 +1,3 @@\n+# Title\n+\n+body\n' }]);
        expect(edits({ path: 'n.md', file_text: 'x' })[0].diff).toBe('@@ -0,0 +1,1 @@\n+x\n');
    });

    it('is empty for other calls and edits it cannot read', () => {
        for (const input of [{ command: 'ls' }, { file_path: 'a' }, { path: 'a', old_str: 'x', new_str: 'x' }, { path: 'a', edits: [{ old_string: 'a', new_string: 'b' }, { insert: 'c' }] }, [], null, 'text', { diff: 'no patch' }]) {
            expect(edits(input)).toEqual([]);
        }
        expect(fileEditsOf('not json', 100)).toEqual([]);
    });

    it('splits the git diff of a Codex file change by file', () => {
        const diff = [
            'diff --git a/src/a.ts b/src/a.ts', 'index 1..2 100644', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -10,2 +10,2 @@ fn', ' x', '--- old', '+new',
            'diff --git /dev/null b/new.ts', 'new file mode 100644', '--- /dev/null', '+++ b/new.ts', '@@ -0,0 +1 @@', '+hi',
            'diff --git a/gone.ts /dev/null', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
            'diff --git a/old.ts b/moved.ts', 'similarity index 100%', 'rename from old.ts', 'rename to moved.ts',
            'diff --git a/i.png b/i.png', 'index 1..2 100644', 'Binary files a/i.png and b/i.png differ', '',
        ].join('\n');
        expect(edits({ changes: [{ path: '/r/src/a.ts', kind: 'update' }], diff })).toEqual([
            { path: 'src/a.ts', diff: '@@ -10,2 +10,2 @@ fn\n x\n--- old\n+new\n' },
            { path: 'new.ts', diff: '@@ -0,0 +1 @@\n+hi\n' },
            { path: 'gone.ts', diff: '@@ -1 +0,0 @@\n-bye\n' },
            { path: 'moved.ts', diff: '@@ -0,0 +0,0 @@\n\\ Renamed from old.ts\n' },
            { path: 'i.png', diff: '@@ -0,0 +0,0 @@\n\\ Binary file\n' },
        ]);
    });

    it('reads an apply_patch patch, as a field or as the whole input', () => {
        const patch = [
            '*** Begin Patch', '*** Update File: a.ts', '*** Move to: b.ts', '@@ class A', ' x', '', '-old', '+new', '@@', '+end', '*** End of File',
            '*** Add File: c.ts', '+one', '+two', '*** Delete File: d.ts', '*** End Patch',
        ].join('\n');
        const expected = [
            { path: 'b.ts', diff: '@@ -1,3 +1,3 @@\n x\n \n-old\n+new\n@@ -0,0 +1,1 @@\n+end\n' },
            { path: 'c.ts', diff: '@@ -0,0 +1,2 @@\n+one\n+two\n' },
            { path: 'd.ts', diff: '@@ -0,0 +0,0 @@\n\\ File deleted\n' },
        ];
        expect(edits({ input: patch })).toEqual(expected);
        expect(edits({ patch })).toEqual(expected);
        expect(edits(patch)).toEqual(expected);
    });

    it('cuts the diffs at the end of a line and says so', () => {
        const [first] = edits({ path: 'a', content: 'aaaa\nbbbb\ncccc\n' }, 28);
        expect(first.diff).toBe('@@ -0,0 +1,3 @@\n+aaaa\n+bbbb\n\\ The rest is too long to show\n');
        const patch = '*** Add File: a\n+aaaaaaaaaaaaaaaaaaaa\n*** Add File: b\n+b';
        expect(edits({ patch }, 40).map(e => e.diff.split('\n').at(-2))).toEqual(['+aaaaaaaaaaaaaaaaaaaa', '\\ The rest is too long to show']);
    });
});

describe('listedMessage', () => {
    const inputJson = JSON.stringify({ file_path: 'a.ts', content: 'x'.repeat(50) + '\n' + 'y'.repeat(50) });
    const message = () => create(MessageSchema, { parts: [
        { id: 'tool-1', kind: { case: 'toolCall', value: { name: 'Write', inputJson, children: [{ name: 'Edit', inputJson }] } } },
    ] });
    const call = (m: ReturnType<typeof message>) => m.parts[0].kind.case === 'toolCall' ? m.parts[0].kind.value : undefined;

    it('adds the edits only when the caller asks for details, read from the whole input', () => {
        const m = message();
        expect(call(listedMessage(m, undefined))?.fileEdits).toEqual([]);
        expect(call(listedMessage(m, 0))?.fileEdits).toEqual([]);
        expect(call(limitToolOutputs(m, 200))?.fileEdits).toEqual([]);
        const listed = call(listedMessage(m, 130));
        expect(listed?.fileEdits[0].diff).toContain('y'.repeat(50));
        expect(listed?.children[0].fileEdits).toHaveLength(1);
        expect(call(m)?.fileEdits).toEqual([]);
    });
});
