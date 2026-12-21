//! `node_path_join` against what Node's `path.posix.join` / `path.win32.join`
//! answer for the same parts (values checked with Node 24).

use coc_base::workspace::node_path_join;

#[test]
fn posix_join_matches_node() {
    let cases: &[(&[&str], &str)] = &[
        (&["/a/b", "c.md"], "/a/b/c.md"),
        (&["/a/b/", "c"], "/a/b/c"),
        (&["/a/sub/../.", "x"], "/a/x"),
        (&["a", "../../b"], "../b"),
        (&["", "x"], "x"),
        (&["", ""], "."),
        (&["/", "x"], "/x"),
        (&["/..", "x"], "/x"),
        (&["a\\b", "c"], "a\\b/c"),
        (&["a/", ""], "a/"),
        (&["//a", "b"], "/a/b"),
    ];
    for (parts, want) in cases {
        assert_eq!(node_path_join(false, parts), *want, "{parts:?}");
    }
}

#[test]
fn win32_join_matches_node() {
    let cases: &[(&[&str], &str)] = &[
        (&["C:\\a\\b", "c.md"], "C:\\a\\b\\c.md"),
        (&["C:/a/b/", "c"], "C:\\a\\b\\c"),
        (&["C:\\a\\sub\\..\\.", "x"], "C:\\a\\x"),
        (&["\\\\server\\share\\t", "x"], "\\\\server\\share\\t\\x"),
        (&["\\\\server\\share", "x"], "\\\\server\\share\\x"),
        (&["//a", "b"], "\\\\a\\b\\"),
        (&["///a", "b"], "\\a\\b"),
        (&["a/b", "c"], "a\\b\\c"),
        (&["", ""], "."),
    ];
    for (parts, want) in cases {
        assert_eq!(node_path_join(true, parts), *want, "{parts:?}");
    }
}
