"""A stand-in model API inside the distribution: Anthropic Messages and OpenAI
Responses. The first agent request gets the tool calls named on the command
line, each later one the results it sent back as plain text."""
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = sys.argv[1]
CALLS = json.loads(sys.argv[2])  # [{"name": ..., "input": {...}}]


def anthropic(body):
    results = [part for message in body["messages"] if isinstance(message["content"], list)
               for part in message["content"] if part.get("type") == "tool_result"]
    names = {tool.get("name") for tool in body.get("tools", [])}
    calls = [] if results else [call for call in CALLS if call["name"] in names]
    blocks = [{"type": "tool_use", "id": "toolu_%d" % i, "name": call["name"], "input": call["input"]} for i, call in enumerate(calls)]
    text = "RESULTS " + json.dumps([part.get("content") for part in results])
    yield "message_start", {"message": {"id": "msg_1", "type": "message", "role": "assistant", "model": body["model"], "content": [],
                                        "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}}
    for i, block in enumerate(blocks or [{"type": "text", "text": text}]):
        if block["type"] == "text":
            start, delta = {"type": "text", "text": ""}, {"type": "text_delta", "text": block["text"]}
        else:
            start, delta = {**block, "input": {}}, {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}
        yield "content_block_start", {"index": i, "content_block": start}
        yield "content_block_delta", {"index": i, "delta": delta}
        yield "content_block_stop", {"index": i}
    yield "message_delta", {"delta": {"stop_reason": "tool_use" if blocks else "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 1}}
    yield "message_stop", {}


def responses(body):
    item = {"type": "message", "id": "msg_1", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": "codex answered", "annotations": []}]}
    usage = {"input_tokens": 1, "input_tokens_details": None, "output_tokens": 1, "output_tokens_details": None, "total_tokens": 2}
    yield "response.created", {"response": {"id": "resp_1"}}
    yield "response.output_item.done", {"output_index": 0, "item": item}
    yield "response.completed", {"response": {"id": "resp_1", "usage": usage}}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", 0)))
        with open(LOG, "ab") as log:
            log.write(self.path.encode() + b" " + raw + b"\n")
        path = self.path.split("?")[0]
        if path.endswith("/count_tokens"):
            return self.answer(200, "application/json", b'{"input_tokens": 1}')
        make = anthropic if path.endswith("/messages") else responses if path.endswith("/responses") else None
        if make is None:
            return self.answer(404, "application/json", b"{}")
        frames = "".join("event: %s\ndata: %s\n\n" % (kind, json.dumps({"type": kind, **data})) for kind, data in make(json.loads(raw)))
        self.answer(200, "text/event-stream", frames.encode())

    def do_GET(self):
        self.answer(404, "application/json", b"{}")

    def answer(self, status, kind, body):
        self.send_response(status)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(("0.0.0.0", 0), Handler)
print("port=%d" % server.server_port, flush=True)
server.serve_forever()
