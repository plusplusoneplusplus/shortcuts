//! `coc-server`: see the crate docs in `lib.rs` and `coc-server --help`.

use std::process::ExitCode;

use coc_server::cli::{self, Parsed};
use coc_server::command_line;

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1).peekable();
    if command_line::is_command_line(args.peek().map(|arg| arg.as_os_str())) {
        return ExitCode::from(command_line::run(args.skip(1)));
    }
    let options = match cli::parse(args, |key| std::env::var_os(key)) {
        Ok(Parsed::Run(options)) => options,
        Ok(Parsed::Help) => {
            print!("{}", cli::USAGE);
            return ExitCode::SUCCESS;
        }
        Err(message) => {
            eprintln!("coc-server: {message}\n\n{}", cli::USAGE);
            return ExitCode::from(2);
        }
    };
    let entry = match options.entry.clone().or_else(|| {
        let exe = std::env::current_exe().ok();
        let cwd = std::env::current_dir().ok();
        cli::find_entry(exe.as_deref(), cwd.as_deref())
    }) {
        Some(entry) => entry,
        None => {
            eprintln!(
                "coc-server: cannot find packages/coc/dist/index.js; build packages/coc or pass --entry (or COC_SERVER_ENTRY)"
            );
            return ExitCode::from(2);
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("coc-server: cannot start the async runtime: {error}");
            return ExitCode::FAILURE;
        }
    };
    // `run` spawns the Node child from this (main) thread, which Linux's
    // parent-death signal is tied to.
    let code = runtime.block_on(coc_server::run(options, entry));
    // Do not wait for connection tasks (an open WebSocket) to wind down.
    runtime.shutdown_background();
    ExitCode::from(u8::try_from(code).unwrap_or(1))
}
