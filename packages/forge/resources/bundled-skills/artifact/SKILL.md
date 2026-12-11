---
name: artifact
description: Create or update a static artifact (document, code, diagram or SVG image) beside the chat. Use when the user selects /artifact or asks for a plan, report, notes, code file, diagram or image they can review.
metadata:
  author: CoC
  version: "0.0.1"
---

# Artifact

Put the main result in an artifact when this skill is selected. The text after `/artifact` is the request. Examples include `/artifact write a rollout plan`, `/artifact draw the authentication flow`, and `/artifact create an SVG deployment topology`.

If the remaining request is empty, ask what the user wants created or changed. Do not create an empty artifact.

Artifacts are static: they render the same every time and run no code. If the request needs interaction (a dashboard, widget, live chart or tool), use the `canvas` skill and `extension_canvas` instead. For Kusto results use `kusto_query`.

## Choose the kind

Follow an explicit format request first. Otherwise use the simplest suitable kind:

| Request | Kind | Call |
|---|---|---|
| Plan, notes, report, prose, or mixed text and diagrams | Markdown | `write_artifact` |
| Source code or a code file | Code with the matching language | `write_artifact` with `kind: "code"` and `language` |
| Diagram embedded in a written document | Markdown with Mermaid | `write_artifact` |
| Spatial diagram meant to be viewed as a drawing | Excalidraw | `write_artifact` with `kind: "excalidraw"` |
| Standalone vector illustration | SVG | `write_artifact` with `kind: "svg"` |

If the requested format is unsupported, use the nearest supported kind and briefly say which one you chose.

## Create or update

- Create a new artifact when the request does not identify an existing one.
- When the request includes an artifact ID or clearly refers to an artifact in the conversation, call `read_artifact` before editing unless you created that revision in the same turn.
- If more than one artifact could be the update target, ask which one to use before writing.
- Pass `expectedRevision` on every update. On a revision conflict, read the latest revision and reapply the requested change.
- An artifact keeps its kind. To change kind, create a new artifact.
- Set `purpose` when the request gives the artifact a clear role such as `plan`, `notes`, or `goal`.

Keep the complete result in the artifact. End with a short chat summary that references the created or updated artifact instead of duplicating its content. For Excalidraw, include the returned `artifact://<id>` marker verbatim so the drawing renders inline.
