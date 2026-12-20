use coc_native_core::shared_editor::parsing::{parse_code_blocks, tables};
use coc_native_core::shared_editor::{
    create_anchor, extract_selection, needs_relocation, relocate, text, Anchor, AnchorMatchConfig,
};

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

#[test]
fn anchors_keep_utf16_positions_and_shifted_lines() {
    let content = units("before\nhello \u{1f600}\nend");
    let anchor =
        create_anchor(&content, 2.0, 2.0, 7.0, 9.0, &AnchorMatchConfig::default()).unwrap();
    assert_eq!(anchor.selected_text, units("\u{1f600}"));
    let shifted = units("inserted\nbefore\nhello \u{1f600}\nend");
    let result = relocate(&shifted, &anchor, &AnchorMatchConfig::default()).unwrap();
    assert_eq!(result.reason, "exact_match");
    assert_eq!(result.start_line, Some(3.0));
    assert_eq!(result.start_column, Some(7.0));
    assert_eq!(result.end_column, Some(9.0));
    assert!(needs_relocation(&shifted, &anchor, 2.0, 2.0, 7.0, 9.0).unwrap());
    assert_eq!(extract_selection(&units("\u{1f600}"), 1.0, 1.0, 1.0, 2.0).unwrap(), [0xd83d]);
    assert_eq!(text::levenshtein(&[0xd800], &[0xdc00]), 1);
}

#[test]
fn removed_text_uses_line_fallback_or_not_found() {
    let config = AnchorMatchConfig::default();
    let anchor = Anchor {
        selected_text: units("absent"),
        context_before: vec![],
        context_after: vec![],
        original_line: 2.0,
        text_hash: "unused".into(),
    };
    let result = relocate(&units("one\ntwo"), &anchor, &config).unwrap();
    assert_eq!(result.reason, "line_fallback");
    assert_eq!(result.end_column, Some(4.0));
    assert_eq!(relocate(&units("one"), &anchor, &config).unwrap().reason, "not_found");
}

#[test]
fn parser_retains_variable_fences_and_table_line_contract() {
    let blocks = parse_code_blocks("````rust\r\n```\r\nbody\r\n````");
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].code, "```\nbody");
    assert_eq!(blocks[0].end_line, 4);
    let parsed = tables("| a | b |\n| :-- | --: |\n| row | cell |\nend");
    assert_eq!(parsed[0].start_line, 1);
    assert_eq!(parsed[0].end_line, 4);
    assert_eq!(parsed[0].alignments, ["left", "right"]);
}
