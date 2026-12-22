//! whisper.cpp model files: one shared download per file, its progress and
//! last error, and deletion. Process-wide state, like the module-level maps
//! the TypeScript kept. A partial file is never left at the final path.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::thread;

use super::proc::{self, FETCH_FAILED};
use super::whisper::whisper_model_path;

/// Where the ggml models are downloaded from.
pub const MODEL_BASE_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main";

/// Bytes received so far for a model that is downloading.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DownloadProgress {
    pub received_bytes: f64,
    /// From Content-Length; none when the server did not send one.
    pub total_bytes: Option<f64>,
}

struct Download {
    progress: Mutex<DownloadProgress>,
    result: Mutex<Option<Result<String, String>>>,
    done: Condvar,
}

#[derive(Default)]
struct State {
    downloads: HashMap<String, Arc<Download>>,
    failures: HashMap<String, String>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);

fn state() -> std::sync::MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Bytes received so far for a model that is downloading, else none.
pub fn download_progress(data_dir: &str, model: &str) -> Option<DownloadProgress> {
    let download = state().downloads.get(&whisper_model_path(data_dir, model)).cloned()?;
    let progress = *download.progress.lock().unwrap_or_else(|e| e.into_inner());
    Some(progress)
}

/// The last download error for a model, cleared when a new download starts.
pub fn download_error(data_dir: &str, model: &str) -> Option<String> {
    state().failures.get(&whisper_model_path(data_dir, model)).cloned()
}

fn fetch_to(url: &str, tmp: &str, download: &Download) -> Result<(), String> {
    let rt = proc::runtime()?;
    rt.block_on(async {
        let client = proc::http_client(false, None)?;
        let mut res = client.get(url).send().await.map_err(|_| FETCH_FAILED.to_owned())?;
        if !res.status().is_success() {
            return Err(format!("Model download failed: HTTP {}", res.status().as_u16()));
        }
        let total = res
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|n| *n > 0.0);
        *download.progress.lock().unwrap_or_else(|e| e.into_inner()) =
            DownloadProgress { received_bytes: 0.0, total_bytes: total };
        let mut file = fs::File::create(tmp).map_err(|e| e.to_string())?;
        while let Some(chunk) = res.chunk().await.map_err(|_| "terminated".to_owned())? {
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            download.progress.lock().unwrap_or_else(|e| e.into_inner()).received_bytes +=
                chunk.len() as f64;
        }
        file.flush().map_err(|e| e.to_string())
    })
}

fn run_download(target: String, url: String, download: Arc<Download>) {
    let result = (|| {
        if let Some(dir) = Path::new(&target).parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = format!("{target}.{}.download", std::process::id());
        let fetched = fetch_to(&url, &tmp, &download)
            .and_then(|()| fs::rename(&tmp, &target).map_err(|e| e.to_string()));
        if fetched.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        fetched.map(|()| target.clone())
    })();
    let mut st = state();
    if let Err(message) = &result {
        st.failures.insert(target.clone(), message.clone());
    }
    st.downloads.remove(&target);
    drop(st);
    *download.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(result);
    download.done.notify_all();
}

/// Start the model's download unless it is on disk or already downloading;
/// returns the download to wait for, or the path when it is there.
fn start(data_dir: &str, model: &str, base_url: &str) -> Result<String, Arc<Download>> {
    let target = whisper_model_path(data_dir, model);
    if Path::new(&target).exists() {
        return Ok(target);
    }
    let mut st = state();
    if let Some(existing) = st.downloads.get(&target) {
        return Err(Arc::clone(existing));
    }
    st.failures.remove(&target);
    let download = Arc::new(Download {
        progress: Mutex::new(DownloadProgress::default()),
        result: Mutex::new(None),
        done: Condvar::new(),
    });
    st.downloads.insert(target.clone(), Arc::clone(&download));
    drop(st);
    let url = format!("{base_url}/ggml-{model}.bin");
    let worker = Arc::clone(&download);
    thread::Builder::new()
        .name("whisper-model-download".into())
        .spawn(move || run_download(target, url, worker))
        .expect("spawn download thread");
    Err(download)
}

/// The model file's path, downloading it once if missing. Concurrent callers
/// share one download. `base_url` defaults to [`MODEL_BASE_URL`].
pub fn ensure_whisper_model(
    data_dir: &str,
    model: &str,
    base_url: Option<&str>,
) -> Result<String, String> {
    match start(data_dir, model, base_url.unwrap_or(MODEL_BASE_URL)) {
        Ok(path) => Ok(path),
        Err(download) => {
            let mut result = download.result.lock().unwrap_or_else(|e| e.into_inner());
            while result.is_none() {
                result = download.done.wait(result).unwrap_or_else(|e| e.into_inner());
            }
            result.clone().expect("finished")
        }
    }
}

/// Start a download in the background; progress and errors are read back
/// with [`download_progress`] and [`download_error`].
pub fn start_whisper_model_download(data_dir: &str, model: &str, base_url: Option<&str>) {
    let _ = start(data_dir, model, base_url.unwrap_or(MODEL_BASE_URL));
}

/// Delete a downloaded model file. Returns false while it is downloading.
pub fn delete_whisper_model(data_dir: &str, model: &str) -> bool {
    let target = whisper_model_path(data_dir, model);
    let mut st = state();
    if st.downloads.contains_key(&target) {
        return false;
    }
    let _ = fs::remove_file(&target);
    st.failures.remove(&target);
    true
}
