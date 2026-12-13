import { snippetParts } from './searchSnippets';

/** A search snippet as plain text runs with `<mark>` hits; never raw HTML. */
export function SnippetText({ snippet }: { snippet: string }) {
    return (
        <>
            {snippetParts(snippet).map((part, n) => (part.hit ? <mark key={n}>{part.text}</mark> : <span key={n}>{part.text}</span>))}
        </>
    );
}
