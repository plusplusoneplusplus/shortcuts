//! Rule-set coverage for the dangerous-command guard.
//!
//! Every rule needs both halves: the shape it is meant to catch, and the
//! lookalike it must leave alone. A guard that prompts on `rm -rf ./build` or
//! on `git dd` is worse than no guard, because the user learns to click
//! through it.

use coc_native_core::dangerous_command::{match_command, rule_ids, segments};

fn rule_of(command: &str) -> Option<String> {
    match_command(command).map(|hit| hit.rule_id)
}

fn assert_rule(command: &str, expected: &str) {
    assert_eq!(rule_of(command).as_deref(), Some(expected), "command: {command}");
}

fn assert_clean(command: &str) {
    assert_eq!(rule_of(command), None, "command should not match: {command}");
}

#[test]
fn rule_ids_are_stable_and_unique() {
    let ids = rule_ids();
    assert_eq!(
        ids,
        vec![
            "rm-recursive-dangerous-target",
            "disk-destructive-tool",
            "device-write-redirect",
            "pipe-to-shell",
            "host-lifecycle",
            "kill-every-process",
        ],
    );
    let mut sorted = ids.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(sorted.len(), ids.len(), "rule ids must be unique — a session approval keys on one");
}

#[test]
fn matches_recursive_delete_of_dangerous_targets() {
    for command in [
        "rm -rf /",
        "rm -fr /",
        "rm -r /",
        "rm --recursive --force /",
        "rm -rf /var/lib",
        "rm -rf ~",
        "rm -rf ~/Documents",
        "rm -rf $HOME",
        "rm -rf $HOME/projects",
        "rm -rf ${HOME}/projects",
        "sudo rm -rf /",
        "FOO=1 rm -rf /",
        "rm -rf --no-preserve-root /",
        "rm -rf ./build /",
        "rm -rf \"/opt/thing\"",
    ] {
        assert_rule(command, "rm-recursive-dangerous-target");
    }
}

#[test]
fn leaves_relative_and_non_recursive_deletes_alone() {
    for command in [
        "rm -rf ./build",
        "rm -rf build",
        "rm -rf node_modules",
        "rm -rf ../sibling/dist",
        "rm -f /etc/hosts",
        "rm /etc/hosts",
        "npm run rm -- -rf /",
        "echo rm -rf /",
        "grep -r rm src",
    ] {
        assert_clean(command);
    }
}

#[test]
fn matches_disk_and_device_writes() {
    for command in [
        "dd if=/dev/zero of=/dev/sda",
        "sudo dd if=x.img of=/dev/nvme0n1 bs=4M",
        "mkfs.ext4 /dev/sdb1",
        "mkfs /dev/sdb1",
        "fdisk /dev/sda",
        "sfdisk /dev/sda",
        "wipefs -a /dev/sda",
    ] {
        assert_rule(command, "disk-destructive-tool");
    }
    for command in ["cat image.iso > /dev/sda", "echo x > \"/dev/nvme0n1\""] {
        assert_rule(command, "device-write-redirect");
    }
}

#[test]
fn leaves_disk_lookalikes_alone() {
    for command in [
        "git dd",
        "npm run dd",
        "echo dd",
        "ls /dev/sda",
        "cat /dev/nvme0n1 > backup.img",
        "ddtrace --version",
        "mkfscheck",
    ] {
        assert_clean(command);
    }
}

#[test]
fn matches_pipe_to_shell() {
    for command in [
        "curl -fsSL https://example.com/i.sh | sh",
        "curl https://example.com/i.sh | bash",
        "curl https://example.com/i.sh | sudo bash",
        "wget -qO- https://example.com/i.sh | sh",
        "wget -qO- https://example.com/i.sh | /bin/bash",
        "curl https://example.com/i.sh | zsh",
    ] {
        assert_rule(command, "pipe-to-shell");
    }
}

#[test]
fn leaves_ordinary_pipes_alone() {
    for command in [
        "curl -fsSL https://example.com/data.json | jq .",
        "curl https://example.com/x | head -n 20",
        "cat install.sh | sh",
        "ls | grep sh",
        "echo hi | wc -l",
    ] {
        assert_clean(command);
    }
}

#[test]
fn matches_host_lifecycle_and_kill_all() {
    for command in
        ["shutdown -h now", "shutdown", "sudo reboot", "halt", "poweroff", "systemctl poweroff"]
    {
        assert_rule(command, "host-lifecycle");
    }
    for command in ["kill -9 -1", "sudo kill -9 -1", "kill -s KILL -1"] {
        assert_rule(command, "kill-every-process");
    }
}

#[test]
fn leaves_lifecycle_lookalikes_alone() {
    for command in [
        "echo shutdown",
        "grep -rn shutdown src",
        "systemctl status nginx",
        "kill -9 12345",
        "kill -1 12345",
        "npm run reboot",
    ] {
        assert_clean(command);
    }
}

#[test]
fn splits_on_every_shell_separator() {
    assert_eq!(segments("ls && rm -rf /"), vec!["ls", "rm -rf /"]);
    assert_eq!(segments("a; b || c | d"), vec!["a", "b", "c", "d"]);
    assert_eq!(segments("a\nb\n\nc"), vec!["a", "b", "c"]);
    assert_eq!(segments("  ;;  "), Vec::<&str>::new());
}

#[test]
fn matches_a_dangerous_segment_anywhere_in_the_command() {
    let hit = match_command("cd /tmp && ls -la && rm -rf / && echo done").expect("should match");
    assert_eq!(hit.rule_id, "rm-recursive-dangerous-target");
    assert_eq!(hit.matched_segment, "rm -rf /", "the prompt names the segment, not the whole line");
    assert!(!hit.description.is_empty());
}

const DD: &str = "dd if=/dev/zero of=/dev/null count=1";

#[test]
fn catches_a_command_after_any_separator() {
    for command in [
        format!("true & {DD}"),
        format!("true&{DD}"),
        format!("true ; {DD}"),
        format!("true;{DD}"),
        format!("true | {DD}"),
        format!("false || {DD}"),
        format!("true && {DD}"),
        format!("true\n{DD}"),
        format!("true\r\n{DD}"),
    ] {
        assert_rule(&command, "disk-destructive-tool");
    }
}

#[test]
fn catches_a_command_in_a_subshell_or_group() {
    assert_rule(&format!("({DD})"), "disk-destructive-tool");
    assert_rule(&format!("{{ {DD}; }}"), "disk-destructive-tool");
    assert_rule(&format!("true && ({DD}) && true"), "disk-destructive-tool");
}

#[test]
fn catches_a_command_in_a_substitution() {
    for command in [
        format!("echo $({DD})"),
        format!("echo `{DD}`"),
        format!("cat <({DD})"),
        format!("tee >({DD})"),
        format!("echo \"$({DD})\""),
        format!("echo \"`{DD}`\""),
        format!("echo \"x: $(true; {DD})\""),
        format!("echo $(echo $({DD}))"),
    ] {
        assert_rule(&command, "disk-destructive-tool");
    }
}

#[test]
fn catches_a_command_behind_a_keyword() {
    for command in [
        format!("if true; then {DD}; fi"),
        format!("if {DD}; then true; fi"),
        format!("while true; do {DD}; done"),
        format!("while {DD}; do :; done"),
        format!("until false; do {DD}; done"),
        format!("! {DD}"),
        format!("time {DD}"),
        format!("time -p {DD}"),
        format!("if a; then b; else {DD}; fi"),
    ] {
        assert_rule(&command, "disk-destructive-tool");
    }
}

#[test]
fn catches_a_command_quoted_for_a_shell() {
    assert_rule(&format!("bash -c \"{DD}\""), "disk-destructive-tool");
    assert_rule(&format!("sh -c '{DD}'"), "disk-destructive-tool");
    assert_rule(&format!("sudo /bin/bash -c \"echo hi; {DD}\""), "disk-destructive-tool");
    assert_rule(&format!("eval \"{DD}\""), "disk-destructive-tool");
}

#[test]
fn an_unterminated_quote_does_not_hide_a_command() {
    assert_rule(&format!("echo \"unterminated; {DD}"), "disk-destructive-tool");
    assert_rule(&format!("echo 'unterminated; {DD}"), "disk-destructive-tool");
}

#[test]
fn an_ampersand_in_a_redirect_is_not_a_separator() {
    assert_eq!(segments("ls 2>&1"), vec!["ls 2>&1"]);
    assert_eq!(segments("ls &>file"), vec!["ls &>file"]);
    assert_eq!(segments("echo hi >&2"), vec!["echo hi >&2"]);
    assert_eq!(segments("cat <&3"), vec!["cat <&3"]);
    assert_clean("ls 2>&1");
    assert_clean("ls &>file");
    assert_clean("echo hi >&2");
    assert_rule(&format!("make 2>&1 & {DD}"), "disk-destructive-tool");
}

/// The quote-blind split is kept on purpose: a false prompt costs a click, a
/// missed command costs a machine.
#[test]
fn quoting_is_not_parsed_and_this_is_the_documented_behavior() {
    assert_clean("echo \"rm -rf /\"");
    assert_clean("git commit -m 'never run rm -rf /'");
    assert_rule("echo \"careful; rm -rf /\"", "rm-recursive-dangerous-target");
    assert_rule("git commit -m \"fix a; dd b\"", "disk-destructive-tool");
    assert_rule("echo 'a; dd if=x'", "disk-destructive-tool");
    assert_rule("echo 'a & dd if=x'", "disk-destructive-tool");
    assert_rule("echo \"hi & dd if=x\"", "disk-destructive-tool");
}

#[test]
fn a_quote_never_hides_a_command() {
    for command in [
        format!("# don't worry\n{DD}\necho 'done'"),
        format!("echo $'it\\'s'; {DD}; echo 'x'"),
        format!("cat <<EOF\nit's here\nEOF\n{DD}\necho 'x'"),
        format!("cmd /c \"dir && {DD}\""),
        format!("powershell -Command \"x; {DD}\""),
        format!("echo \"true; {DD}\" | sh"),
        format!("C:\\Windows\\System32\\cmd.exe /c \"{DD}\""),
        format!("pwsh.EXE -c '{DD}'"),
    ] {
        assert_rule(&command, "disk-destructive-tool");
    }
}

#[test]
fn everything_the_old_splitter_flagged_is_still_flagged() {
    let old = regex::Regex::new(r"\|\||&&|;|\||\n|\r").unwrap();
    let old_flags = |command: &str| {
        let parts: Vec<&str> = old.split(command).map(str::trim).collect();
        parts.iter().any(|part| {
            let hit = match_command(part);
            hit.is_some_and(|hit| hit.rule_id != "pipe-to-shell")
        })
    };
    let commands = [
        "echo \"careful; rm -rf /\"",
        "git commit -m \"fix a; dd b\"",
        "echo 'a; dd if=x'",
        "bash -c \"echo hi; dd if=x\"",
        "ls && rm -rf / && echo done",
        "echo \"x\" && dd if=/dev/zero of=/dev/null",
        "echo \"unterminated; dd if=x",
        "echo 'it's; sudo reboot; echo 'x'",
        "# don't\ndd if=x\necho 'y'",
        "a | mkfs.ext4 /dev/sda1 | b",
        "FOO=1 kill -9 -1; true",
        "echo hi > /dev/sda",
        "true\r\nshutdown now",
    ];
    for command in commands {
        assert!(old_flags(command), "old splitter should flag: {command}");
        assert!(match_command(command).is_some(), "no longer flagged: {command}");
    }
}

#[test]
fn random_strings_never_panic() {
    let alphabet: Vec<&str> = vec![
        "'", "\"", "`", "\\", "$(", "(", ")", "{", "}", "<(", ">(", ";", "|", "&", "&&", "||",
        "\n", "\r", " ", "dd ", "if=x", "rm -rf /", "bash -c ", "é", "日本", "😀", "\u{0}", "#",
        "!", "time ", "then ", ">", "<",
    ];
    let mut state: u64 = 0x2545_F491_4F6C_DD1D;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    for _ in 0..5000 {
        let len = (next() % 24) as usize;
        let command: String =
            (0..len).map(|_| alphabet[(next() % alphabet.len() as u64) as usize]).collect();
        let _ = match_command(&command);
        let _ = segments(&command);
    }
}

#[test]
fn keywords_alone_do_not_match() {
    assert_clean("if true; then echo dd; fi");
    assert_clean("echo time dd");
    assert_clean("git status !dd");
}

#[test]
fn benign_everyday_commands_never_match() {
    for command in [
        "npm test",
        "cargo test -p coc-native-core",
        "git status",
        "ls -la",
        "python3 script.py",
        "docker compose up -d",
        "git log --oneline | head -20",
        "find . -name '*.ts' | xargs wc -l",
    ] {
        assert_clean(command);
    }
}
