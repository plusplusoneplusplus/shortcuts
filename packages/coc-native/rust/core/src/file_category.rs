//! Is a file an image, text, or opaque bytes? One table for chat attachments
//! (inline a file's text into the prompt or not) and forwarded uploads.

const TEXT_MIMES: &[&str] = &[
    "application/json",
    "application/xml",
    "application/javascript",
    "application/typescript",
    "application/x-yaml",
    "application/yaml",
    "application/toml",
    "application/x-sh",
    "application/x-httpd-php",
    "application/sql",
    "application/graphql",
    "application/xhtml+xml",
    "application/x-python-code",
];

const TEXT_EXTENSIONS: &str = "txt md markdown json yaml yml toml xml html htm css js jsx ts tsx \
    mjs cjs py rb go rs java kt kts scala c h cpp hpp cc cxx cs swift sh bash zsh fish ps1 bat cmd \
    sql graphql gql r lua php pl pm ex exs erl hrl hs clj cljs cljc elm vue svelte astro tf hcl \
    ini cfg conf env properties csv tsv log diff patch dockerfile makefile cmake gradle sbt proto \
    thrift avsc prisma";

/// The MIME type of a file known only by name.
const UNKNOWN: &str = "application/octet-stream";

fn is_text_extension(extension: &str) -> bool {
    TEXT_EXTENSIONS.split_ascii_whitespace().any(|known| known == extension.to_lowercase())
}

/// `image`, `text` or `binary`. The MIME type wins when it is meaningful; the
/// extension decides otherwise (`Dockerfile` counts as one). Anything
/// unrecognized is `binary`: reading real bytes as UTF-8 corrupts them silently.
pub fn file_category(mime_type: &str, file_name: &str) -> &'static str {
    if mime_type.starts_with("image/") {
        return "image";
    }
    let extension = file_name.rsplit('.').next().unwrap_or_default();
    let base = file_name.rsplit(['/', '\\']).next().unwrap_or_default();
    let text = mime_type.starts_with("text/")
        || TEXT_MIMES.contains(&mime_type)
        || is_text_extension(extension)
        || (mime_type == UNKNOWN && is_text_extension(base));
    if text {
        "text"
    } else {
        "binary"
    }
}

/// [`file_category`] of a file known only by name.
pub fn file_category_by_name(file_name: &str) -> &'static str {
    file_category(UNKNOWN, file_name)
}
