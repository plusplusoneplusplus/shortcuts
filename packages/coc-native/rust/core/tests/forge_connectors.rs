use coc_native_core::forge_connectors::*;

#[test]
fn port_info_reads_json_and_table_output() {
    assert_eq!(
        parse_http_port_info(r#"[{"portNumber":3000,"protocol":"http","portUri":"https://a.x"}]"#),
        Ok((3000.0, Some("https://a.x".into())))
    );
    let table = "Port  Protocol  Port URI\n----  --------  --------\n3000  http      https://x/  \n3001  tcp\n";
    assert_eq!(parse_http_port_info(table), Ok((3000.0, Some("https://x/".into()))));
}

#[test]
fn port_info_errors_use_forge_codes() {
    assert_eq!(parse_http_port_info("  ").unwrap_err().0, "unparsable-output");
    assert_eq!(parse_http_port_info("3000 https").unwrap_err().0, "zero-http-ports");
    assert_eq!(parse_http_port_info("3000 http\n3001 http").unwrap_err().0, "multiple-http-ports");
}

#[test]
fn forwarded_port_matches_the_host_port() {
    let out = "Forwarding from 127.0.0.1:63770 to host port 46279.";
    assert_eq!(parse_forwarded_port(out, 46279.0), Some(63770));
    assert_eq!(parse_forwarded_port(out, 1.0), None);
    assert_eq!(parse_forwarded_port("Forwarding port 9 to local port 70000", 9.0), None);
}

#[test]
fn command_errors_and_ssh_rules() {
    assert_eq!(
        classify_command_error(Some("ENOENT"), "", "", ""),
        "devtunnel CLI is not installed or not on PATH"
    );
    assert_eq!(
        classify_command_error(None, "x", "", "Please LOGIN"),
        "devtunnel CLI is not authenticated"
    );
    assert_eq!(classify_command_error(None, "  ", "", ""), "devtunnel command failed");
    assert_eq!(last_stderr_line("a\n b \r\n\n"), Some("b".into()));
    assert!(is_permanent_ssh_error("permission DENIED") && !is_permanent_ssh_error("timed out"));
    assert_eq!(format_delay(2000.0), "2s");
    assert_eq!(format_delay(75000.0), "1.3m");
    assert_eq!(format_delay(120000.0), "2m");
}
