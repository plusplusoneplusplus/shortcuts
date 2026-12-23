//! `BatchReads` through a front that owns one of the services in it.

mod common;

use common::Front;
use serde_json::{json, Value};

const PROJECT: &str = "coc.v1.ProjectService/ListRepos";
const LIST: &str = "coc.v1.CommentService/ListComments";

/// The body of one uncompressed envelope.
fn envelope(message: &Value) -> Vec<u8> {
    let message = message.to_string().into_bytes();
    let mut out = vec![0];
    out.extend((message.len() as u32).to_be_bytes());
    out.extend(message);
    out
}

fn batch(methods: &[&str]) -> Vec<u8> {
    let reads: Vec<Value> =
        methods.iter().map(|method| json!({ "method": method, "requestJson": "{}" })).collect();
    envelope(&json!({ "reads": reads }))
}

#[tokio::test]
async fn a_batch_without_an_owned_read_reaches_node_as_it_came() {
    let front = Front::start("COMMENT_SERVICE").await;
    for body in [
        batch(&[PROJECT, "coc.v1.CommentService/CreateComment"]),
        // More reads than a batch may have, and bodies Node refuses.
        batch(&[LIST; 65]),
        batch(&[LIST])[..9].to_vec(),
        [batch(&[LIST]), batch(&[LIST])].concat(),
        b"{}".to_vec(),
    ] {
        front.batch(body.clone()).await;
        let got = front.node_got();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0, "/rpc/coc.v1.ServerService/BatchReads");
        assert_eq!(got[0].1, String::from_utf8_lossy(&body));
    }
}

#[tokio::test]
async fn owned_reads_are_answered_here_and_the_rest_goes_to_node() {
    let front = Front::start("FILE_SERVICE").await;
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("only-here")).unwrap();
    let picker = json!({ "root": { "kind": "ROOT_KIND_SERVER" }, "path": dir.path() });
    let read = |method: &str, request: &str| json!({ "method": method, "requestJson": request });
    let list = "coc.v1.FileService/ListFiles";
    let answer = front
        .batch(envelope(&json!({ "reads": [
            read(PROJECT, "{}"),
            read(list, &picker.to_string()),
            read(list, "not json"),
        ] })))
        .await;
    assert!(answer.contains(r#"{"index":1,"responseJson":"{"#), "{answer}");
    assert!(answer.contains("only-here"), "{answer}");

    // Node got what is its own, and the read whose error it words, each alone.
    let mut got: Vec<String> = front
        .node_got()
        .into_iter()
        .filter(|(path, _)| path.ends_with("/BatchReads"))
        .map(|(_, body)| body)
        .collect();
    got.sort();
    assert_eq!(got.len(), 2, "{got:?}");
    assert!(got.iter().any(|body| body.contains(PROJECT) && !body.contains(list)), "{got:?}");
    assert!(got.iter().any(|body| body.contains("not json") && !body.contains(PROJECT)), "{got:?}");

    // This Node server answers no stream, so the batch ends as failed: the
    // dashboard then sends the reads without an answer one by one.
    let end = r#"{"error":{"code":"unavailable","message":"the CoC server is not reachable"}}"#;
    assert!(answer.ends_with(end), "{answer}");
}
