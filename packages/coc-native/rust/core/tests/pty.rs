//! Behavioural tests for PTY processes and the streaming UTF-8 decoder.

use coc_native_core::pty::Utf8StreamDecoder;

#[test]
fn decoder_holds_a_split_multibyte_character_until_it_completes() {
    let bytes = "a€b😀".as_bytes();
    // Every split point, including inside the 3- and 4-byte characters.
    for split in 0..=bytes.len() {
        let mut decoder = Utf8StreamDecoder::new();
        let first = decoder.decode(&bytes[..split]);
        let second = decoder.decode(&bytes[split..]);
        assert!(!first.contains('\u{FFFD}') && !second.contains('\u{FFFD}'), "split {split}");
        assert_eq!(format!("{first}{second}{}", decoder.finish()), "a€b😀");
    }
}

#[test]
fn decoder_feeds_one_byte_at_a_time() {
    let mut decoder = Utf8StreamDecoder::new();
    let text: String = "héllo 世界 😀".bytes().map(|b| decoder.decode(&[b])).collect();
    assert_eq!(text, "héllo 世界 😀");
}

#[test]
fn decoder_replaces_invalid_bytes_and_keeps_going() {
    let mut decoder = Utf8StreamDecoder::new();
    assert_eq!(decoder.decode(b"a\xffb\xc3\x28c"), "a\u{FFFD}b\u{FFFD}(c");
}

#[test]
fn decoder_flushes_a_truncated_tail_lossily() {
    let mut decoder = Utf8StreamDecoder::new();
    assert_eq!(decoder.decode(b"ok\xe2\x82"), "ok");
    assert_eq!(decoder.finish(), "\u{FFFD}");
    assert_eq!(decoder.finish(), "");
}

#[cfg(unix)]
mod unix {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use coc_native_core::pty::{PtyEvent, PtyExit, PtyProcess, PtySpawnOptions};

    const TIMEOUT: Duration = Duration::from_secs(10);

    fn sh(script: &str) -> PtySpawnOptions {
        PtySpawnOptions {
            file: "sh".into(),
            args: vec!["-c".into(), script.into()],
            cwd: None,
            env: None,
            cols: 80,
            rows: 24,
        }
    }

    struct Run {
        process: PtyProcess,
        events: mpsc::Receiver<PtyEvent>,
        output: String,
        /// Names this run in a failure, when a test starts several.
        label: &'static str,
        started: Instant,
    }

    impl Run {
        fn start(options: PtySpawnOptions) -> Self {
            Self::start_labeled("run", options)
        }

        fn start_labeled(label: &'static str, options: PtySpawnOptions) -> Self {
            let (tx, events) = mpsc::channel();
            let started = Instant::now();
            let process = PtyProcess::spawn(options, move |event| {
                let _ = tx.send(event);
            })
            .expect("spawn");
            Self { process, events, output: String::new(), label, started }
        }

        /// Which run failed, its child's pid and timing, and on macOS what the
        /// system log says about that pid. Only built when a test fails: the
        /// macOS runner has SIGKILLed a fresh `sh` before its first output, and
        /// nothing in this binary sends that signal then.
        fn diagnostics(&self) -> String {
            let pid = self.process.pid();
            format!(
                "{} (pid {pid}) failed {:?} after spawn, exited={}{}",
                self.label,
                self.started.elapsed(),
                self.process.has_exited(),
                system_log(pid),
            )
        }

        /// Collect output until it contains `needle`.
        fn wait_for(&mut self, needle: &str) {
            let deadline = Instant::now() + TIMEOUT;
            while !self.output.contains(needle) {
                let left = deadline.saturating_duration_since(Instant::now());
                match self.events.recv_timeout(left) {
                    Ok(PtyEvent::Data(text)) => self.output.push_str(&text),
                    other => panic!(
                        "waiting for {needle:?}, got {other:?}; output {:?}; {}",
                        self.output,
                        self.diagnostics()
                    ),
                }
            }
        }

        /// Collect output until the exit, which must be the last event.
        fn wait_exit(&mut self) -> PtyExit {
            loop {
                match self.events.recv_timeout(TIMEOUT).expect("event before timeout") {
                    PtyEvent::Data(text) => self.output.push_str(&text),
                    PtyEvent::Exit(exit) => {
                        assert!(
                            self.events.recv_timeout(Duration::from_millis(200)).is_err(),
                            "nothing after exit"
                        );
                        return exit;
                    }
                }
            }
        }
    }

    /// System log lines that name `pid` from the last few minutes (macOS only).
    #[cfg(target_os = "macos")]
    fn system_log(pid: u32) -> String {
        let predicate = format!("eventMessage CONTAINS \"{pid}\" OR processIdentifier == {pid}");
        let output = std::process::Command::new("log")
            .args(["show", "--style", "compact", "--last", "3m", "--predicate", &predicate])
            .output();
        match output {
            Ok(out) => {
                let text = String::from_utf8_lossy(&out.stdout);
                let lines: Vec<&str> = text.lines().collect();
                let tail = &lines[lines.len().saturating_sub(40)..];
                format!(
                    "\nsystem log for pid {pid} ({} lines, last 40):\n{}",
                    lines.len(),
                    tail.join("\n")
                )
            }
            Err(error) => format!("\nsystem log unavailable: {error}"),
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn system_log(_pid: u32) -> String {
        String::new()
    }

    #[test]
    fn delivers_output_then_the_exit_code() {
        let mut run = Run::start(sh("echo hi; exit 3"));
        assert!(run.process.pid() > 0);
        let exit = run.wait_exit();
        assert!(run.output.contains("hi"), "{:?}", run.output);
        assert_eq!(exit, PtyExit { exit_code: 3, signal: Some(0) });
        assert!(run.process.has_exited());
    }

    #[test]
    fn reports_the_terminating_signal() {
        let mut run = Run::start(sh("kill -TERM $$"));
        assert_eq!(run.wait_exit(), PtyExit { exit_code: 0, signal: Some(libc::SIGTERM) });
    }

    #[test]
    fn kill_defaults_to_sighup_and_accepts_a_signal() {
        let mut run = Run::start_labeled("SIGHUP run", sh("echo ready; sleep 30"));
        run.wait_for("ready");
        run.process.kill(None).expect("kill");
        assert_eq!(run.wait_exit().signal, Some(libc::SIGHUP));

        let mut run = Run::start_labeled("SIGKILL run", sh("echo ready; sleep 30"));
        run.wait_for("ready");
        run.process.kill(Some(libc::SIGKILL)).expect("kill");
        assert_eq!(run.wait_exit().signal, Some(libc::SIGKILL));
        // Killing an exited child is a no-op, never a signal to a recycled pid.
        run.process.kill(None).expect("kill after exit");
    }

    #[test]
    fn writes_reach_the_child_and_echo_back() {
        let mut run = Run::start(PtySpawnOptions { file: "cat".into(), args: vec![], ..sh("") });
        run.process.write("hello pty\n".as_bytes()).expect("write");
        // Once from the terminal's echo, once from cat.
        run.wait_for("hello pty\r\nhello pty\r\n");
        run.process.kill(None).expect("kill");
        run.wait_exit();
        run.process.write(b"ignored after exit").expect("write after exit");
    }

    #[test]
    fn resize_changes_what_the_child_sees() {
        let mut run = Run::start(sh("stty size; read line; stty size"));
        run.wait_for("24 80");
        run.process.resize(100, 30).expect("resize");
        run.process.write(b"\n").expect("write");
        run.wait_exit();
        assert!(run.output.contains("30 100"), "{:?}", run.output);
        run.process.resize(90, 20).expect("resize after exit is a no-op");
    }

    #[test]
    fn passes_cwd_and_exactly_the_given_environment() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cwd = dir.path().canonicalize().expect("canonical");
        let mut run = Run::start(PtySpawnOptions {
            cwd: Some(cwd.clone()),
            env: Some(vec![
                ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
                ("COC_PTY_TEST".into(), "π=3.14".into()),
            ]),
            ..sh("pwd -P; echo \"v=$COC_PTY_TEST\"; echo \"home=${HOME:-unset}\"")
        });
        run.wait_exit();
        assert!(run.output.contains(cwd.to_str().unwrap()), "{:?}", run.output);
        assert!(run.output.contains("v=π=3.14"), "{:?}", run.output);
        assert!(run.output.contains("home=unset"), "{:?}", run.output);
    }

    #[test]
    fn multibyte_output_arrives_intact() {
        let mut run =
            Run::start(sh("i=0; while [ $i -lt 2000 ]; do printf '€😀'; i=$((i+1)); done"));
        run.wait_exit();
        assert!(!run.output.contains('\u{FFFD}'));
        assert_eq!(run.output.matches("€😀").count(), 2000);
    }

    #[test]
    fn spawning_a_missing_program_fails() {
        let error = PtyProcess::spawn(
            PtySpawnOptions { file: "/definitely/not/a/program".into(), args: vec![], ..sh("") },
            |_| {},
        );
        assert!(error.is_err());
    }
}
