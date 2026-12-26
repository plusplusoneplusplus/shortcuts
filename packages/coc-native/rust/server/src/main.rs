//! `coc-server`: see the crate docs in `lib.rs` and `coc-server --help`.

use std::process::ExitCode;

use coc_native_core::agent_work;
use coc_server::cli::{self, Parsed};
use coc_server::{command_line, script_engine, wsl_agent};

fn main() -> ExitCode {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    coc_server::malloc_limits::limit_arenas();

    let mut args = std::env::args_os();
    let is_coc = command_line::is_coc(args.next().as_deref());
    let mut args = args.peekable();
    if command_line::is_command_line(args.peek().map(|arg| arg.as_os_str())) {
        return ExitCode::from(command_line::run(args.skip(1)));
    }
    if wsl_agent::is_tool_bridge(args.peek().map(|arg| arg.as_os_str())) {
        return wsl_agent::run_tool_bridge();
    }
    if script_engine::is_script_engine(args.peek().map(|arg| arg.as_os_str())) {
        return script_engine::run();
    }
    if agent_work::is_agent_watch(args.peek().map(|arg| arg.as_os_str())) {
        agent_work::run_agent_watch(std::io::BufReader::new(std::io::stdin()));
        return ExitCode::SUCCESS;
    }
    // Last, because this process starts itself with the words above.
    if is_coc {
        let words: Vec<String> = args.map(|word| word.to_string_lossy().into_owned()).collect();
        return ExitCode::from(command_line::run_alone(&words));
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
    match coc_server::run_to_end(options) {
        Ok(ended) => ExitCode::from(u8::try_from(ended.code).unwrap_or(1)),
        Err(message) => {
            eprintln!("coc-server: {message}");
            ExitCode::from(2)
        }
    }
}
