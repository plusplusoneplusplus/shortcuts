//! whisper.cpp facts and text rules: the model catalog, where the binaries
//! and model files live, the language flag, and the cleanup of whisper's
//! output. Also the small pure helpers of the voice service (prompt trim,
//! WAV check, Foundry Local endpoint and model choice).

use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use regress::Regex;

use super::js;
use crate::forge_skills::node_path;

/// One downloadable ggml model.
#[derive(Clone, Copy, Debug)]
pub struct WhisperModelInfo {
    pub id: &'static str,
    /// Approximate download size in MB (the real size comes from the download).
    pub size_mb: u32,
    pub english_only: bool,
    /// One line on when to pick it.
    pub note: &'static str,
    pub recommended: bool,
}

const fn info(
    id: &'static str,
    size_mb: u32,
    english_only: bool,
    note: &'static str,
) -> WhisperModelInfo {
    WhisperModelInfo { id, size_mb, english_only, note, recommended: false }
}

/// The model catalog shown in Admin > Voice, ordered from fastest to most accurate.
pub const WHISPER_MODEL_INFO: &[WhisperModelInfo] = &[
    info("tiny.en", 75, true, "Fastest, least accurate."),
    info("base.en", 142, true, "Fast, good for short English notes."),
    info("small.en", 466, true, "Noticeably more accurate English."),
    info("medium.en", 1530, true, "High-accuracy English, slower."),
    info("tiny", 75, false, "Fastest multilingual."),
    info("base", 142, false, "Fast multilingual."),
    info("small", 466, false, "Balanced multilingual."),
    info("medium", 1530, false, "High-accuracy multilingual, slower."),
    info(
        "large-v3-turbo-q5_0",
        574,
        false,
        "Compressed large-v3-turbo: near-best accuracy at a third of the size.",
    ),
    WhisperModelInfo {
        id: "large-v3-turbo",
        size_mb: 1620,
        english_only: false,
        note: "Near large-v3 accuracy, much faster. Best choice on a recent Mac or GPU.",
        recommended: true,
    },
    info("large-v3", 3100, false, "Most accurate, slowest."),
];

/// The model used when `voice.model` is unset or unknown.
pub const DEFAULT_WHISPER_MODEL: &str = "base.en";

pub fn is_whisper_model(value: &str) -> bool {
    WHISPER_MODEL_INFO.iter().any(|m| m.id == value)
}

const BINARY_NAMES: [&str; 2] = ["whisper-cli", "whisper-cpp"];
/// Where package managers install whisper.cpp; a desktop app launched from
/// Finder has a minimal PATH.
const EXTRA_BIN_DIRS: &[&str] =
    if cfg!(windows) { &[] } else { &["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] };
const PATH_DELIMITER: char = if cfg!(windows) { ';' } else { ':' };

fn is_file(path: &str) -> bool {
    fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
}

fn env_path() -> String {
    std::env::var("PATH").or_else(|_| std::env::var("Path")).unwrap_or_default()
}

/// Find the whisper.cpp CLI: the configured path, else `whisper-cli` /
/// `whisper-cpp` on PATH or in common install dirs.
pub fn find_whisper_binary(configured: Option<&str>) -> Option<String> {
    if let Some(configured) = configured.filter(|c| !c.is_empty()) {
        return Path::new(configured).exists().then(|| configured.to_owned());
    }
    let path = env_path();
    let mut dirs: Vec<&str> = path.split(PATH_DELIMITER).filter(|d| !d.is_empty()).collect();
    dirs.extend_from_slice(EXTRA_BIN_DIRS);
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE".into())
            .split(';')
            .map(str::to_lowercase)
            .collect()
    } else {
        vec![String::new()]
    };
    for name in BINARY_NAMES {
        for dir in &dirs {
            for ext in &exts {
                let candidate = node_path::join(&[dir, &format!("{name}{ext}")]);
                if is_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// `path.extname`.
fn extname(p: &str) -> &str {
    let base_start = p.rfind(|c| c == '/' || (cfg!(windows) && c == '\\')).map_or(0, |i| i + 1);
    let base = p[base_start..].trim_end_matches(|c| c == '/' || (cfg!(windows) && c == '\\'));
    match base.rfind('.') {
        Some(0) | None => "",
        Some(i) => &base[i..],
    }
}

/// `whisper-server` next to the whisper-cli binary (same install), if it is there.
pub fn find_whisper_server_binary(cli_binary: Option<&str>) -> Option<String> {
    let cli = cli_binary.filter(|c| !c.is_empty())?;
    let candidate =
        node_path::join(&[&node_path::dirname(cli), &format!("whisper-server{}", extname(cli))]);
    is_file(&candidate).then_some(candidate)
}

/// `<dataDir>/voice/models/ggml-<model>.bin`.
pub fn whisper_model_path(data_dir: &str, model: &str) -> String {
    node_path::join(&[data_dir, "voice", "models", &format!("ggml-{model}.bin")])
}

/// Folder that holds a CoC-managed whisper.cpp install.
pub fn managed_whisper_dir(data_dir: &str) -> String {
    node_path::join(&[data_dir, "voice", "bin"])
}

/// A directory's entries in Node's `readdirSync` order (libuv sorts them by
/// bytes on Unix; Windows lists them in the file system's order).
fn read_dir_sorted(dir: &str) -> Option<Vec<(String, fs::FileType)>> {
    let mut entries: Vec<(String, fs::FileType)> = fs::read_dir(dir)
        .ok()?
        .filter_map(|e| {
            let e = e.ok()?;
            Some((e.file_name().to_string_lossy().into_owned(), e.file_type().ok()?))
        })
        .collect();
    if cfg!(unix) {
        entries.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    }
    Some(entries)
}

/// The whisper-cli inside a CoC-managed install, searched two folders deep
/// (the Windows zip has a `Release/` folder). `windows` picks `.exe` names.
pub fn find_managed_whisper_binary(data_dir: &str, windows: bool) -> Option<String> {
    let names: &[&str] = if windows {
        &["whisper-cli.exe", "whisper-cpp.exe"]
    } else {
        &["whisper-cli", "whisper-cpp"]
    };
    fn search(dir: &str, depth: u32, names: &[&str]) -> Option<String> {
        let entries = read_dir_sorted(dir)?;
        for name in names {
            if entries.iter().any(|(n, t)| t.is_file() && n.to_lowercase() == *name) {
                let (found, _) = entries.iter().find(|(n, _)| n.to_lowercase() == *name)?;
                return Some(node_path::join(&[dir, found]));
            }
        }
        if depth == 0 {
            return None;
        }
        entries
            .iter()
            .filter(|(_, t)| t.is_dir())
            .find_map(|(n, _)| search(&node_path::join(&[dir, n]), depth - 1, names))
    }
    search(&managed_whisper_dir(data_dir), 2, names)
}

/// Pick the whisper language flag: English-only models must use `en`.
pub fn whisper_language(model: &str, language: Option<&str>) -> String {
    if model.ends_with(".en") {
        return "en".into();
    }
    match language.map(js::trim) {
        Some(l) if !l.is_empty() => l.to_owned(),
        _ => "auto".into(),
    }
}

/// Words whisper uses when it captions a sound instead of transcribing
/// speech: "[BLANK_AUDIO]", "(upbeat music)", "*laughs*". It writes them for
/// silence, room noise or background music, and they are never what the user said.
const SOUND_WORDS: &[&str] = &[
    "audio",
    "applause",
    "background",
    "barking",
    "beep",
    "beeping",
    "beeps",
    "blank",
    "breath",
    "breathes",
    "breathing",
    "buzz",
    "buzzing",
    "chatter",
    "chatting",
    "cheering",
    "chime",
    "chimes",
    "chirping",
    "chuckle",
    "chuckles",
    "chuckling",
    "clapping",
    "clatter",
    "click",
    "clicking",
    "clicks",
    "cough",
    "coughing",
    "coughs",
    "crosstalk",
    "crying",
    "ding",
    "footsteps",
    "gasps",
    "groans",
    "hum",
    "humming",
    "hums",
    "inaudible",
    "indistinct",
    "laugh",
    "laughing",
    "laughs",
    "laughter",
    "mumbles",
    "mumbling",
    "murmuring",
    "music",
    "noise",
    "noises",
    "pause",
    "ringing",
    "rumbling",
    "rustling",
    "sigh",
    "sighing",
    "sighs",
    "silence",
    "sniffing",
    "sniffles",
    "sniffs",
    "sound",
    "sounds",
    "static",
    "tapping",
    "throat",
    "thud",
    "ticking",
    "typing",
    "whirring",
    "whistling",
    "whooshing",
    "wind",
];
/// Words that only describe or qualify a caption's sound: "(soft upbeat music playing)".
const SOUND_QUALIFIERS: &[&str] = &[
    "a",
    "and",
    "ambient",
    "bell",
    "bird",
    "birds",
    "bright",
    "calm",
    "car",
    "cheerful",
    "clears",
    "clock",
    "continues",
    "crickets",
    "distant",
    "dog",
    "dogs",
    "door",
    "dramatic",
    "electronic",
    "engine",
    "faint",
    "fades",
    "fan",
    "gentle",
    "gong",
    "happy",
    "heavy",
    "in",
    "instrumental",
    "intense",
    "keyboard",
    "light",
    "loud",
    "low",
    "machine",
    "mellow",
    "mouse",
    "no",
    "of",
    "ominous",
    "out",
    "phone",
    "piano",
    "playful",
    "playing",
    "plays",
    "quiet",
    "rain",
    "sad",
    "slow",
    "soft",
    "suspenseful",
    "the",
    "traffic",
    "upbeat",
    "water",
    "whimsical",
];

static TIMESTAMP: LazyLock<Regex> =
    LazyLock::new(|| js::regex(r"^\[\d+:\d+[\d:.]* --> [\d:.]+\]", ""));
/// A bracketed, parenthesized or starred span standing apart from words (not
/// `fn(a)`), with the space before it.
static CAPTION: LazyLock<Regex> = LazyLock::new(|| {
    js::regex(r"(?:^|\s+)(?:\[([^\[\]\n]*)\]|\(([^()\n]*)\)|\*([^*\n]+)\*)(?=$|[\s.,!?;:])", "g")
});
/// A caption of a sound not in the lists, at the start or end of the text:
/// one to three lowercase words ending in "-ing", "(water spraying)".
static EDGE_ACTION: LazyLock<Regex> = LazyLock::new(|| {
    let action = r"(?:\(([a-z]+(?:[ -][a-z]+){0,2}ing)\)|\[([a-z]+(?:[ -][a-z]+){0,2}ing)\])[.!]?";
    js::regex(&format!(r"^{action}(?:\s+|$)|\s+{action}$"), "g")
});
static MUSIC_NOTES: LazyLock<Regex> = LazyLock::new(|| js::regex("[♩♪♫♬]", "g"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| js::regex(r"\s+", "g"));
static NON_ALPHA: LazyLock<Regex> = LazyLock::new(|| js::regex("[^a-z]+", ""));
static LETTER_OR_NUMBER: LazyLock<Regex> = LazyLock::new(|| js::regex(r"[\p{L}\p{N}]", "u"));

/// True when every word of the span is a sound word or qualifier, and at
/// least one is a sound word.
fn is_sound_caption(inner: &str) -> bool {
    let lower = inner.to_lowercase();
    let mut words = Vec::new();
    let mut last = 0;
    for m in NON_ALPHA.find_iter(&lower) {
        words.push(&lower[last..m.start()]);
        last = m.end();
    }
    words.push(&lower[last..]);
    words.retain(|w| !w.is_empty());
    words.iter().any(|w| SOUND_WORDS.contains(w))
        && words.iter().all(|w| SOUND_WORDS.contains(w) || SOUND_QUALIFIERS.contains(w))
}

/// Join whisper's output lines (one per segment) into one paragraph, without
/// timestamps or sound captions. Other bracketed text is kept as said.
pub fn clean_whisper_output(stdout: &str) -> String {
    let lines: Vec<String> = stdout
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .map(|line| js::replace_first_with(&TIMESTAMP, line, |_| String::new()))
        .collect();
    let joined = lines.join(" ");
    let text = js::replace_all_with(&CAPTION, &joined, |m| {
        let inner = js::group(m, 1, &joined)
            .or_else(|| js::group(m, 2, &joined))
            .or_else(|| js::group(m, 3, &joined));
        if is_sound_caption(inner.unwrap_or("")) {
            String::new()
        } else {
            js::matched(m, &joined).to_owned()
        }
    });
    let text = js::replace_all_with(&MUSIC_NOTES, &text, |_| String::new());
    let text = js::replace_all_with(&SPACES, &text, |_| " ".to_owned());
    let text = js::trim(&text).to_owned();
    let text = js::replace_all_with(&EDGE_ACTION, &text, |_| String::new());
    let text = js::trim(&text);
    // Only punctuation left (e.g. "(music)." or "- [Music]"): nothing was said.
    if js::test(&LETTER_OR_NUMBER, text) {
        text.to_owned()
    } else {
        String::new()
    }
}

/// Whisper reads at most ~224 prompt tokens; keep the latest text, cut at a word.
pub const MAX_VOICE_PROMPT_CHARS: usize = 1000;

/// The tail of `prompt` that whisper can use as context, or none when there is none.
pub fn trim_voice_prompt(prompt: Option<&str>, max: usize) -> Option<String> {
    let collapsed = js::replace_all_with(&SPACES, prompt.unwrap_or(""), |_| " ".to_owned());
    let clean = js::trim(&collapsed);
    if clean.is_empty() {
        return None;
    }
    let units: Vec<u16> = clean.encode_utf16().collect();
    if units.len() <= max {
        return Some(clean.to_owned());
    }
    let cut = units.len() - max;
    let tail = &units[cut..];
    // Drop a word cut in half, unless it is very long.
    if units[cut - 1] == u16::from(b' ') {
        return Some(String::from_utf16_lossy(tail));
    }
    match tail.iter().position(|u| *u == u16::from(b' ')) {
        Some(space) if space < 40 => Some(String::from_utf16_lossy(&tail[space + 1..])),
        _ => Some(String::from_utf16_lossy(tail)),
    }
}

/// True for a RIFF/WAVE header.
pub fn is_wav(buf: &[u8]) -> bool {
    buf.len() > 44 && &buf[0..4] == b"RIFF" && &buf[8..12] == b"WAVE"
}

const LOOPBACK_HOSTS: [&str; 4] = ["127.0.0.1", "localhost", "[::1]", "::1"];

/// The WHATWG `hostname` of a parsed URL (IPv6 in brackets).
fn url_hostname(url: &url::Url) -> String {
    match url.host() {
        Some(url::Host::Ipv6(addr)) => format!("[{addr}]"),
        Some(host) => host.to_string(),
        None => String::new(),
    }
}

/// Whether `endpoint` parses as a URL on a loopback host.
pub fn is_loopback_url(endpoint: &str) -> Result<bool, String> {
    let url = url::Url::parse(endpoint).map_err(|_| "Invalid URL".to_owned())?;
    Ok(LOOPBACK_HOSTS.contains(&url_hostname(&url).as_str()))
}

static HTTP_URL: LazyLock<Regex> = LazyLock::new(|| js::regex(r#"https?:\/\/[^\s"'<>]+"#, "g"));

/// Pull the first loopback http(s) base URL out of `foundry service status` output.
pub fn parse_foundry_endpoint(output: &str) -> Option<String> {
    HTTP_URL.find_iter(output).find_map(|m| {
        let url = url::Url::parse(js::matched(&m, output)).ok()?;
        let hostname = url_hostname(&url);
        if !LOOPBACK_HOSTS.contains(&hostname.as_str()) {
            return None;
        }
        let host = match url.port() {
            Some(port) => format!("{hostname}:{port}"),
            None => hostname,
        };
        Some(format!("{}://{host}", url.scheme()))
    })
}

/// Choose the loaded model whose id matches the configured alias, else any Whisper model.
pub fn pick_foundry_whisper_model(ids: &[String], preferred: &str) -> Option<String> {
    let want = preferred.to_lowercase();
    ids.iter()
        .find(|id| id.to_lowercase() == want)
        .or_else(|| ids.iter().find(|id| id.to_lowercase().contains(&want)))
        .or_else(|| ids.iter().find(|id| id.to_lowercase().contains("whisper")))
        .cloned()
}
