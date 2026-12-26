import { type MarkedExtension, type Token } from 'marked';

/** Only an attribute-free break tag may bypass HTML escaping. */
function isHtmlLineBreak(token: Token): boolean {
    return !('inRawBlock' in token && token.inRawBlock === true) && /^<br[ \t]*\/?>$/i.test(token.raw);
}

export const htmlLineBreakMarkedExtension: MarkedExtension = {
    extensions: [{
        name: 'html',
        renderer(token) {
            return isHtmlLineBreak(token) ? '<br>' : false;
        },
    }],
};
