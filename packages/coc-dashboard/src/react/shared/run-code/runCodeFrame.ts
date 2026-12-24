/**
 * Code inside a diagram or an SVG: how to notice it, and the page that runs it.
 *
 * The page goes into an `<iframe sandbox="allow-scripts">`, so it has an origin of its own and can't reach CoC's
 * page, storage or API. Its CSP blocks every request except the Mermaid script.
 */
import { MERMAID_CDN } from '../../../shared/mermaidLoader';

export type RunCodeKind = 'mermaid' | 'svg';

const JAVASCRIPT_LINK = /javascript\s*:/i;
/** `click id call fn()` and `click id fn`; `click id href "…"` and `click id "…"` are plain links. */
const CLICK_CALL = /^\s*click\s+\S+\s+(?:call\s+\S|(?!href\b|call\b)[A-Za-z_$])/i;
/** `callback Name "fn"` in class diagrams. */
const CLASS_CALLBACK = /^\s*callback\s+\S+\s+"/i;

function mermaidHasCode(source: string): boolean {
    return JAVASCRIPT_LINK.test(source)
        || source.split(/[\n;]/).some(line => CLICK_CALL.test(line) || CLASS_CALLBACK.test(line));
}

function svgHasCode(source: string): boolean {
    return JAVASCRIPT_LINK.test(source) || /<(?:\w+:)?script[\s>/]/i.test(source) || /<[^>]*\son[a-z]+\s*=/i.test(source);
}

/** Whether `source` holds code that CoC's own rendering leaves out. Only decides if running it is offered. */
export function hasCode(kind: RunCodeKind, source: string): boolean {
    return kind === 'mermaid' ? mermaidHasCode(source) : svgHasCode(source);
}

/** A JavaScript literal that is safe inside an inline `<script>`. */
function scriptLiteral(value: unknown): string {
    return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** `alert` shows its text in the frame; `javascript:` links run there, and other links stay put. */
const FRAME_SCRIPT = `
window.alert = function (text) {
    var note = document.createElement('div');
    note.className = 'run-code-note';
    note.textContent = String(text);
    note.onclick = function () { note.remove(); };
    document.body.appendChild(note);
};
document.addEventListener('click', function (event) {
    var link = event.target.closest && event.target.closest('a');
    if (!link) return;
    var href = link.getAttribute('href') || link.getAttribute('xlink:href') || '';
    if (href.charAt(0) === '#') return;
    event.preventDefault();
    if (!/^\\s*javascript:/i.test(href)) return;
    var script = document.createElement('script');
    script.textContent = decodeURIComponent(href.replace(/^\\s*javascript:/i, ''));
    document.body.appendChild(script);
    script.remove();
}, true);`;

const FRAME_STYLE = `
html, body { margin: 0; height: 100%; font: 14px sans-serif; }
body { display: flex; }
body > svg, #diagram { margin: auto; }
body > svg { max-width: 100%; max-height: 100%; }
.run-code-note { position: fixed; left: 8px; right: 8px; bottom: 8px; padding: 8px 12px; border-radius: 6px;
    background: #333; color: #fff; font-size: 12px; white-space: pre-wrap; cursor: pointer; }`;

function mermaidBody(source: string, dark: boolean, failed: (message: string) => string): string {
    const config = {
        startOnLoad: false,
        theme: dark ? 'dark' : 'default',
        securityLevel: 'loose',
        flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis' },
        fontSize: 14,
    };
    return `<div id="diagram"></div><script src="${MERMAID_CDN}"></script><script>
(async function () {
    var diagram = document.getElementById('diagram');
    try {
        mermaid.initialize(${scriptLiteral(config)});
        var drawn = await mermaid.render('run-code-diagram', ${scriptLiteral(source)});
        diagram.innerHTML = drawn.svg;
        if (drawn.bindFunctions) drawn.bindFunctions(diagram);
    } catch (error) {
        diagram.textContent = ${scriptLiteral(failed('\u0000'))}.replace('\\u0000', function () { return error.message; });
    }
})();
</script>`;
}

export interface RunCodeFrameOptions {
    dark: boolean;
    /** Text shown in the frame when Mermaid can't draw the diagram. */
    failed: (message: string) => string;
}

/** The full HTML of the closed-off frame. */
export function runCodeFrameHtml(kind: RunCodeKind, source: string, { dark, failed }: RunCodeFrameOptions): string {
    const csp = `default-src 'none'; script-src 'unsafe-inline'${kind === 'mermaid' ? ` ${MERMAID_CDN}` : ''}; `
        + `style-src 'unsafe-inline'; img-src data:; font-src data:`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">`
        + `<style>${FRAME_STYLE}</style><script>${FRAME_SCRIPT}</script></head><body>`
        + (kind === 'mermaid' ? mermaidBody(source, dark, failed) : source)
        + `</body></html>`;
}
