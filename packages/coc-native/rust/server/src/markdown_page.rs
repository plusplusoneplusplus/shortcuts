//! A Markdown artifact as a page, for where nothing renders Markdown.

use pulldown_cmark::{html, Options, Parser};

const STYLE: &str = "body{font:15px/1.55 system-ui,sans-serif;color:#1f2328;margin:0;\
    overflow-wrap:break-word}\
    h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.4em 0 .6em;break-after:avoid}\
    body>:first-child{margin-top:0}\
    h1{font-size:1.9em}h2{font-size:1.45em}h1,h2{border-bottom:1px solid #d1d9e0;padding-bottom:.25em}\
    a{color:#0969da}img{max-width:100%}hr{border:0;border-top:1px solid #d1d9e0}\
    code{font:.88em ui-monospace,Menlo,Consolas,monospace;background:#f1f3f5;border-radius:4px;\
    padding:.15em .35em}\
    pre{background:#f6f8fa;border-radius:6px;padding:12px;white-space:pre-wrap}\
    pre code{background:none;padding:0}\
    blockquote{margin:0;padding:0 1em;border-left:3px solid #d1d9e0;color:#59636e}\
    table{border-collapse:collapse}th,td{border:1px solid #d1d9e0;padding:5px 11px}\
    tr,img,pre{break-inside:avoid}\
    li>input{margin:0 .4em 0 -1.4em}li:has(>input){list-style:none}";

/// HTML in `markdown` stays: whoever shows the page must keep its scripts in.
pub fn page(markdown: &str) -> String {
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES;
    let mut page = format!("<!doctype html><meta charset=\"utf-8\"><style>{STYLE}</style>");
    html::push_html(&mut page, Parser::new_ext(markdown, options));
    page
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_people_write_is_rendered() {
        let page = page(
            "# Plan\n\n| a | b |\n|---|---|\n| ~~1~~ | 你好 |\n\n- [x] done\n\n```rs\na < b\n```\n",
        );
        for part in [
            "<h1>Plan</h1>",
            "<th>a</th>",
            "<td><del>1</del></td>",
            "<td>你好</td>",
            "type=\"checkbox\" checked",
            "a &lt; b",
        ] {
            assert!(page.contains(part), "{part} in {page}");
        }
    }
}
