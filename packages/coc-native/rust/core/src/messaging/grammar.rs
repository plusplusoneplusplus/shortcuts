//! The grammar of marked 12.0.2 (gfm, with and without `breaks`), copied from
//! `Lexer.rules` as the library compiled it. The pattern text is JavaScript's;
//! `regress` runs it with the same semantics.

use std::sync::LazyLock;

use super::js::Re;

pub(super) static BLOCK_NEWLINE: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^(?: *(?:\n|$))+"#, ""));
pub(super) static BLOCK_CODE: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^( {4}[^\n]+(?:\n(?: *(?:\n|$))*)?)+"#, ""));
pub(super) static BLOCK_FENCES: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^ {0,3}(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})([^\n]*)(?:\n|$)(?:|([\s\S]*?)(?:\n|$))(?: {0,3}\1[~`]* *(?=\n|$)|$)"#,
        "",
    )
});
pub(super) static BLOCK_HEADING: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^ {0,3}(#{1,6})(?=\s|$)(.*)(?:\n+|$)"#, ""));
pub(super) static BLOCK_HR: LazyLock<Re> = LazyLock::new(|| {
    Re::new(r#"^ {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)"#, "")
});
pub(super) static BLOCK_BLOCKQUOTE: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^( {0,3}> ?(([^\n]+(?:\n(?! {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)| {0,3}#{1,6}(?:\s|$)| {0,3}>| {0,3}(?:`{3,}(?=[^`\n]*\n)|~{3,})[^\n]*\n| {0,3}(?:[*+-]|1[.)]) |<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?: +|\n|\/?>)|<(?:script|pre|style|textarea|!--)| +\n)[^\n]+)*)|[^\n]*)(?:\n|$))+"#,
        "",
    )
});
pub(super) static BLOCK_LIST: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^( {0,3}(?:[*+-]|\d{1,9}[.)]))([ \t][^\n]+?)?(?:\n|$)"#, ""));
pub(super) static BLOCK_HTML: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^ {0,3}(?:<(script|pre|style|textarea)[\s>][\s\S]*?(?:<\/\1>[^\n]*\n+|$)|<!--(?:-?>|[\s\S]*?(?:-->|$))[^\n]*(\n+|$)|<\?[\s\S]*?(?:\?>\n*|$)|<![A-Z][\s\S]*?(?:>\n*|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>\n*|$)|<\/?(address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?: +|\n|\/?>)[\s\S]*?(?:(?:\n *)+\n|$)|<(?!script|pre|style|textarea)([a-z][\w-]*)(?: +[a-zA-Z:_][\w.:-]*(?: *= *"[^"\n]*"| *= *'[^'\n]*'| *= *[^\s"'=<>`]+)?)*? *\/?>(?=[ \t]*(?:\n|$))[\s\S]*?(?:(?:\n *)+\n|$)|<\/(?!script|pre|style|textarea)[a-z][\w-]*\s*>(?=[ \t]*(?:\n|$))[\s\S]*?(?:(?:\n *)+\n|$))"#,
        "i",
    )
});
pub(super) static BLOCK_DEF: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^ {0,3}\[((?!\s*\])(?:\\.|[^\[\]\\])+)\]: *(?:\n *)?([^<\s][^\s]*|<.*?>)(?:(?: +(?:\n *)?| *\n *)((?:"(?:\\"?|[^"\\])*"|'[^'\n]*(?:\n[^'\n]+)*\n?'|\([^()]*\))))? *(?:\n+|$)"#,
        "",
    )
});
pub(super) static BLOCK_TABLE: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^ *([^\n ].*)\n {0,3}((?:\| *)?:?-+:? *(?:\| *:?-+:? *)*(?:\| *)?)(?:\n((?:(?! *\n| {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)| {0,3}#{1,6}(?:\s|$)| {0,3}>| {4}[^\n]| {0,3}(?:`{3,}(?=[^`\n]*\n)|~{3,})[^\n]*\n| {0,3}(?:[*+-]|1[.)]) |<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?: +|\n|\/?>)|<(?:script|pre|style|textarea|!--)).*(?:\n|$))*)\n*|$)"#,
        "",
    )
});
pub(super) static BLOCK_LHEADING: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^(?!(?:[*+-]|\d{1,9}[.)]) | {4}| {0,3}(?:`{3,}|~{3,})| {0,3}>| {0,3}#{1,6}| {0,3}<[^\n>]+>\n)((?:.|\n(?!\s*?\n|(?:[*+-]|\d{1,9}[.)]) | {4}| {0,3}(?:`{3,}|~{3,})| {0,3}>| {0,3}#{1,6}| {0,3}<[^\n>]+>\n))+?)\n {0,3}(=+|-+) *(?:\n+|$)"#,
        "",
    )
});
pub(super) static BLOCK_PARAGRAPH: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^([^\n]+(?:\n(?! {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)| {0,3}#{1,6}(?:\s|$)| {0,3}>| {0,3}(?:`{3,}(?=[^`\n]*\n)|~{3,})[^\n]*\n| {0,3}(?:[*+-]|1[.)]) |<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?: +|\n|\/?>)|<(?:script|pre|style|textarea|!--)| *([^\n ].*)\n {0,3}((?:\| *)?:?-+:? *(?:\| *:?-+:? *)*(?:\| *)?)(?:\n((?:(?! *\n| {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)| {0,3}#{1,6}(?:\s|$)| {0,3}>| {4}[^\n]| {0,3}(?:`{3,}(?=[^`\n]*\n)|~{3,})[^\n]*\n| {0,3}(?:[*+-]|1[.)]) |<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?: +|\n|\/?>)|<(?:script|pre|style|textarea|!--)).*(?:\n|$))*)\n*|$)| +\n)[^\n]+)*)"#,
        "",
    )
});

pub(super) static INLINE_BACKPEDAL: LazyLock<Re> = LazyLock::new(|| {
    Re::new(r#"(?:[^?!.,:;*_'"~()&]+|\([^)]*\)|&(?![a-zA-Z0-9]+;$)|[?!.,:;*_'"~)]+(?!$))+"#, "")
});
pub(super) static INLINE_ANY_PUNCTUATION: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"\\([\p{P}\p{S}])"#, "u"));
pub(super) static INLINE_AUTOLINK: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s\x00-\x1f<>]*|[a-zA-Z0-9.!#$%&'*+/=?_`{|}~-]+(@)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+(?![-_]))>"#,
        "",
    )
});
pub(super) static INLINE_BLOCK_SKIP: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"\[[^[\]]*?\]\([^\(\)]*?\)|`[^`]*?`|<[^<>]*?>"#, ""));
pub(super) static INLINE_BR: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^( {2,}|\\)\n(?!\s*$)"#, ""));
pub(super) static INLINE_CODE: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)"#, ""));
pub(super) static INLINE_DEL: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^(~~?)(?=[^\s~])([\s\S]*?[^\s~])\1(?=[^~]|$)"#, ""));
pub(super) static INLINE_EM_STRONG_L_DELIM: LazyLock<Re> = LazyLock::new(|| {
    Re::new(r#"^(?:\*+(?:((?!\*)[\p{P}\p{S}])|[^\s*]))|^_+(?:((?!_)[\p{P}\p{S}])|([^\s_]))"#, "u")
});
pub(super) static INLINE_EM_STRONG_R_DELIM_AST: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^[^_*]*?__[^_*]*?\*[^_*]*?(?=__)|[^*]+(?=[^*])|(?!\*)[\p{P}\p{S}](\*+)(?=[\s]|$)|[^\p{P}\p{S}\s](\*+)(?!\*)(?=[\p{P}\p{S}\s]|$)|(?!\*)[\p{P}\p{S}\s](\*+)(?=[^\p{P}\p{S}\s])|[\s](\*+)(?!\*)(?=[\p{P}\p{S}])|(?!\*)[\p{P}\p{S}](\*+)(?!\*)(?=[\p{P}\p{S}])|[^\p{P}\p{S}\s](\*+)(?=[^\p{P}\p{S}\s])"#,
        "u",
    )
});
pub(super) static INLINE_EM_STRONG_R_DELIM_UND: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^[^_*]*?\*\*[^_*]*?_[^_*]*?(?=\*\*)|[^_]+(?=[^_])|(?!_)[\p{P}\p{S}](_+)(?=[\s]|$)|[^\p{P}\p{S}\s](_+)(?!_)(?=[\p{P}\p{S}\s]|$)|(?!_)[\p{P}\p{S}\s](_+)(?=[^\p{P}\p{S}\s])|[\s](_+)(?!_)(?=[\p{P}\p{S}])|(?!_)[\p{P}\p{S}](_+)(?!_)(?=[\p{P}\p{S}])"#,
        "u",
    )
});
pub(super) static INLINE_ESCAPE: LazyLock<Re> =
    LazyLock::new(|| Re::new(r##"^\\([!"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~~|])"##, ""));
pub(super) static INLINE_LINK: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^!?\[((?:\[(?:\\.|[^\[\]\\])*\]|\\.|`[^`]*`|[^\[\]\\`])*?)\]\(\s*(<(?:\\.|[^\n<>\\])+>|[^\s\x00-\x1f]*)(?:\s+("(?:\\"?|[^"\\])*"|'(?:\\'?|[^'\\])*'|\((?:\\\)?|[^)\\])*\)))?\s*\)"#,
        "",
    )
});
pub(super) static INLINE_NOLINK: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^!?\[((?!\s*\])(?:\\.|[^\[\]\\])+)\](?:\[\])?"#, ""));
pub(super) static INLINE_PUNCTUATION: LazyLock<Re> =
    LazyLock::new(|| Re::new(r#"^((?![*_])[\s\p{P}\p{S}])"#, "u"));
pub(super) static INLINE_REFLINK: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^!?\[((?:\[(?:\\.|[^\[\]\\])*\]|\\.|`[^`]*`|[^\[\]\\`])*?)\]\[((?!\s*\])(?:\\.|[^\[\]\\])+)\]"#,
        "",
    )
});
pub(super) static INLINE_REFLINK_SEARCH: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"!?\[((?:\[(?:\\.|[^\[\]\\])*\]|\\.|`[^`]*`|[^\[\]\\`])*?)\]\[((?!\s*\])(?:\\.|[^\[\]\\])+)\]|!?\[((?!\s*\])(?:\\.|[^\[\]\\])+)\](?:\[\])?(?!\()"#,
        "",
    )
});
pub(super) static INLINE_TAG: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^<!--(?:-?>|[\s\S]*?-->)|^<\/[a-zA-Z][\w:-]*\s*>|^<[a-zA-Z][\w-]*(?:\s+[a-zA-Z:_][\w.:-]*(?:\s*=\s*"[^"]*"|\s*=\s*'[^']*'|\s*=\s*[^\s"'=<>`]+)?)*?\s*\/?>|^<\?[\s\S]*?\?>|^<![a-zA-Z]+\s[\s\S]*?>|^<!\[CDATA\[[\s\S]*?\]\]>"#,
        "",
    )
});
pub(super) static INLINE_TEXT: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^([`~]+|[^`~])(?:(?= {2,}\n)|(?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)|[\s\S]*?(?:(?=[\\<!\[`*~_]|\b_|https?:\/\/|ftp:\/\/|www\.|$)|[^ ](?= {2,}\n)|[^a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-](?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)))"#,
        "",
    )
});
pub(super) static INLINE_URL: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^((?:ftp|https?):\/\/|www\.)(?:[a-zA-Z0-9\-]+\.?)+[^\s<]*|^[A-Za-z0-9._+-]+(@)[a-zA-Z0-9-_]+(?:\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![-_])"#,
        "i",
    )
});
pub(super) static BREAKS_BR: LazyLock<Re> = LazyLock::new(|| Re::new(r#"^( *|\\)\n(?!\s*$)"#, ""));
pub(super) static BREAKS_TEXT: LazyLock<Re> = LazyLock::new(|| {
    Re::new(
        r#"^([`~]+|[^`~])(?:(?= *\n)|(?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)|[\s\S]*?(?:(?=[\\<!\[`*~_]|\b_| *\n|https?:\/\/|ftp:\/\/|www\.|$)|[^ ](?= *\n)|[^a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-](?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)))"#,
        "",
    )
});
