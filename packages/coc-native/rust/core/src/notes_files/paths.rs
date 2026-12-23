//! Note paths as chat bindings store them.

/// A note path relative to its root: forward slashes only, no empty segments.
/// `None` for an empty or absolute path and for `.` or `..` segments.
pub fn normalize_relative_note_path(input: &str) -> Option<String> {
    let forward = input.replace('\\', "/");
    if forward.starts_with('/') {
        return None;
    }
    let segments: Vec<&str> = forward.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() || segments.iter().any(|s| matches!(*s, "." | "..")) {
        return None;
    }
    Some(segments.join("/"))
}

/// The folder a normalized note path sits in, which is what a `per-section`
/// chat binds to: the nearest parent, so `A/b/note.md` belongs to `A/b` and
/// not to `A`. `None` for a note at the notes root.
pub fn note_section_path(note_path: &str) -> Option<&str> {
    note_path.rfind('/').filter(|at| *at > 0).map(|at| &note_path[..at])
}
