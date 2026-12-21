//! Node's `path.posix.resolve` prints `/` on every host, Windows included.

use coc_base::workspace::{node_path_resolve, node_path_resolve_from};

#[test]
fn posix_resolve_keeps_forward_slashes_on_any_host() {
    assert_eq!(node_path_resolve(false, "/a/./b/../c/"), "/a/c");
    assert_eq!(node_path_resolve(false, "/../x"), "/x");
    assert_eq!(node_path_resolve(false, "/"), "/");
    assert_eq!(node_path_resolve_from(false, "/w/a", "../b"), "/w/b");
    assert_eq!(node_path_resolve_from(false, "/w/a", "/abs//x"), "/abs/x");
}
