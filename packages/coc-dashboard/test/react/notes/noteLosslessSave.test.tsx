/**
 * Saving a rich edit changes only what was edited. Runs the real editor and codec: the loss this guards against came
 * from syntax the editor has no node for, which mocks cannot show.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { createHtmlNormalizer } from '@plusplusoneplusplus/tiptap-kit/html';
import { resetEditorHistory } from '@plusplusoneplusplus/tiptap-kit/history';
import { RichEditorCore } from '../../../src/react/features/notes/editor/RichEditorCore';
import { defaultNoteEditorIO } from '../../../src/react/features/notes/editor/NoteEditorIO';
import { openRichMarkdown } from '../../../src/react/shared/markdown-document/markdownRichConversion';

const SOURCE = `---
title: Throwaway
---
# Throwaway test

Edit this line

- first item
- second item with snake_case_name
  - nested item

> [!NOTE]
> A callout.

<!-- keep this comment -->

<details>
<summary>More</summary>

Hidden text.

</details>

A claim with a footnote.[^1]

[^1]: The footnote text.

Setext heading
--------------

* star item
* star item two

Generic \`Map<K>\` and Promise<T> here.

See [[note:Plans/roadmap.md#Next]] and src/app/main.ts.

![chart](.attachments/chart.png)

![OSDI_2026_Survey.pdf](.attachments/a.pdf)

Inline $a_b$ math.

AGENTS.md

| a | b |
|---|--:|
| 1 | 2 |
`;

async function openInEditor(markdown: string) {
    let editor: Editor | undefined;
    render(<RichEditorCore placeholder="" onEditorReady={(ed) => { editor = ed; }} />);
    await waitFor(() => expect(editor).toBeDefined());
    const document = openRichMarkdown({
        markdown,
        io: defaultNoteEditorIO,
        workspaceId: 'ws1',
        normalizeHtml: createHtmlNormalizer(editor!),
    });
    editor!.chain().setMeta('preventAutolink', true).setContent(document.html, { emitUpdate: false }).run();
    resetEditorHistory(editor!);
    return { editor: editor!, save: () => document.toMarkdown(editor!.getHTML()) };
}

function insertAfter(editor: Editor, text: string, insert: string) {
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.text!.includes(text)) at = pos + node.text!.indexOf(text) + text.length;
    });
    editor.view.dispatch(editor.state.tr.insertText(insert, at));
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('saving a rich edit', () => {
    it('writes the file back unchanged when nothing was edited', async () => {
        const { save } = await openInEditor(SOURCE);
        expect(save()).toBe(SOURCE);
    });

    it.each([
        ['Edit this line', ' now', 'Edit this line', 'Edit this line now'],
        ['nested item', ' too', 'nested item', 'nested item too'],
        ['A claim with a footnote.', ' Really.', 'footnote.[^1]', 'footnote. Really.[^1]'],
        ['Hidden text.', ' More.', 'Hidden text.', 'Hidden text. More.'],
    ])('changes only the edited text: %s', async (text, insert, before, after) => {
        const { editor, save } = await openInEditor(SOURCE);
        insertAfter(editor, text, insert);
        expect(save()).toBe(SOURCE.replace(before, after));
    });

    it('returns to the original file when the edit is undone', async () => {
        const { editor, save } = await openInEditor(SOURCE);
        insertAfter(editor, 'Edit this line', ' now');
        editor.commands.undo();
        expect(save()).toBe(SOURCE);
    });
});
