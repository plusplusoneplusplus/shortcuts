//! `ServerService.GetServer` through the proxy with a fake Node server. The
//! answer's bytes are compared with Node's in coc's
//! `rust-front-services.conformance.test.ts`.

mod common;

use serde_json::json;

use common::Front;

const INFO: &str = "/__coc_internal/v1/query/server-info";
const GET: &str = "ServerService/GetServer";

#[tokio::test]
async fn get_server_is_written_here_from_what_node_says() {
    let front = Front::start("SERVER_SERVICE").await;
    let expected = concat!(
        r#"{"server":{"name":"n","apiVersion":52,"chatCount":"3","#,
        r#""features":{"z":1,"a":{"y":[null],"b":true}},"timeZone":"UTC"}}"#,
    );
    assert_eq!(front.rpc_text(GET, json!({})).await, expected);
    let ask = |data_stats, voice| json!({ "dataStats": data_stats, "voice": voice }).to_string();
    assert_eq!(front.node_got(), [(INFO.to_owned(), ask(false, false))]);

    assert_eq!(front.rpc_text(GET, json!({ "readMask": "dataStats,name" })).await, expected);
    assert_eq!(front.node_got(), [(INFO.to_owned(), ask(true, false))]);
}

#[tokio::test]
async fn node_answers_when_it_refuses_the_query_and_for_every_other_method() {
    let front = Front::start("SERVER_SERVICE").await;
    let voice = json!({ "readMask": "voice" });
    assert_eq!(front.rpc(GET, voice.clone()).await, "node");
    let got = front.node_got();
    assert_eq!(got[0].0, INFO);
    assert_eq!(got[1], (format!("/rpc/coc.v1.{GET}"), voice.to_string()));

    assert_eq!(front.rpc("ServerService/RestartServer", json!({})).await, "node");
    assert_eq!(front.node_got().len(), 1);
}
