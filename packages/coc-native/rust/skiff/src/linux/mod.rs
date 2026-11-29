// WebKitGTK integration is pending. Do not advertise a usable browser yet.
pub fn run() {
    skiff::transport::emit(serde_json::json!({
        "available": false,
        "reason": "unsupported-platform",
        "message": "The Linux WebKitGTK backend is not implemented yet."
    }));
}
