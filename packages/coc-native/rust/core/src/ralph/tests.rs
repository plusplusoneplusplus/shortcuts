use super::json::Js;
use super::needs_input::{parse_ralph_needs_input, NeedsInput};
use super::progress::{format_progress_section, parse_progress_sections};
use super::signal::parse_ralph_signal;
use super::text::extract_json_object_string;

fn no_json_error(raw: &str) -> String {
    panic!("unexpected malformed JSON: {raw}")
}

#[test]
fn signal_complete_wins_over_next() {
    let parsed = parse_ralph_signal("RALPH_PROGRESS:\ndid it\nRALPH_NEXT RALPH_COMPLETE");
    assert_eq!(parsed.signal, "RALPH_COMPLETE");
    assert_eq!(parsed.progress, "did it");
}

#[test]
fn signal_needs_identifier_boundaries() {
    assert_eq!(parse_ralph_signal("XRALPH_NEXT").signal, "NONE");
    assert_eq!(parse_ralph_signal("RALPH_NEXTY").signal, "NONE");
    assert_eq!(parse_ralph_signal("é RALPH_NEXT.").signal, "RALPH_NEXT");
}

#[test]
fn empty_fence_is_no_json() {
    assert_eq!(extract_json_object_string("```json\n \n```"), None);
    assert_eq!(extract_json_object_string("a {b {c}} d").as_deref(), Some("{b {c}}"));
}

#[test]
fn progress_sections_round_trip() {
    let md =
        format!("# head\n{}", format_progress_section(2.0, "RALPH_NEXT", "t1", Some("  body\n")));
    let sections = parse_progress_sections(&md);
    assert_eq!(sections.len(), 1);
    assert_eq!(sections[0].iteration, 2.0);
    assert_eq!(sections[0].body, "body");
}

#[test]
fn needs_input_ok_keeps_question_order() {
    let text = "RALPH_NEEDS_INPUT\n```json\n{\"questions\":[{\"type\":\"text\",\"recommendation\":\"r\",\"question\":\" q \"}],\"context\":\"c\"}\n```";
    let NeedsInput::Ok(request) = parse_ralph_needs_input(text, &mut no_json_error) else {
        panic!("expected ok");
    };
    assert_eq!(
        request.to_json(),
        r#"{"context":"c","questions":[{"question":"q","type":"text","recommendation":"r"}]}"#
    );
    assert_eq!(Js::Undef.to_json(), super::json::UNDEFINED_SENTINEL);
}
