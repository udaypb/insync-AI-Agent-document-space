use crate::AppState;
use crate::{document_gateway, patch};
use axum::{
    extract::{Query, State},
    response::{
        sse::{Event, Sse},
        IntoResponse,
    },
    Json,
};
use futures::stream::Stream;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{convert::Infallible, sync::Arc};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use uuid::Uuid;
use yrs::{GetString, Transact};

const API_BASE: &str = "http://127.0.0.1:4000";

// ---------------------------------------------------------------------------
// MCP agent identity embedded in this server instance.
// In a production system these would come from a validated MCP token.
// ---------------------------------------------------------------------------
const MCP_AGENT_ID: &str = "insync-mcp-agent";
const MCP_AGENT_NAME: &str = "Insync MCP Agent";
const MCP_MODEL_NAME: &str = "claude-sonnet-4-6";

// ---------------------------------------------------------------------------
// SSE / session plumbing (unchanged)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct SseQuery {
    #[serde(rename = "documentId")]
    document_id: Option<String>,
}

pub async fn sse_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SseQuery>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let session_id = Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel(100);

    state
        .mcp_sessions
        .lock()
        .await
        .insert(session_id.clone(), tx.clone());

    let doc_param = query
        .document_id
        .map(|id| format!("&documentId={}", id))
        .unwrap_or_default();
    let endpoint_url = format!("/mcp/message?session_id={}{}", session_id, doc_param);
    let _ = tx
        .send(Ok(Event::default().event("endpoint").data(endpoint_url)))
        .await;

    Sse::new(ReceiverStream::new(rx))
}

#[derive(Deserialize)]
pub struct MessageQuery {
    session_id: String,
    #[serde(rename = "documentId")]
    document_id: Option<String>,
}

#[derive(Deserialize)]
pub struct JsonRpcRequest {
    jsonrpc: String,
    id: Value,
    method: String,
    params: Option<Value>,
}

#[derive(Serialize)]
pub struct JsonRpcResponse {
    jsonrpc: String,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

pub async fn message_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<MessageQuery>,
    Json(payload): Json<JsonRpcRequest>,
) -> impl IntoResponse {
    let sessions = state.mcp_sessions.lock().await;
    let sender = match sessions.get(&query.session_id) {
        Some(s) => s.clone(),
        None => return Json(json!({"error": "invalid session"})),
    };
    drop(sessions);

    let doc_id = query.document_id.clone();
    let response = process_json_rpc(payload, state.clone(), doc_id).await;

    if let Some(res) = response {
        let json_str = serde_json::to_string(&res).unwrap();
        let _ = sender
            .send(Ok(Event::default().event("message").data(json_str)))
            .await;
    }

    Json(json!({"ok": true}))
}

// ---------------------------------------------------------------------------
// Comment helpers
// ---------------------------------------------------------------------------

/// Format an actor object into a human-readable string for agent consumption.
fn format_actor(actor: &Value) -> String {
    let actor_type = actor
        .get("actorType")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    match actor_type {
        "human" => {
            let name = actor
                .get("displayName")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown");
            format!("{} (human)", name)
        }
        "agent" => {
            let name = actor
                .get("agentName")
                .and_then(|v| v.as_str())
                .unwrap_or("agent");
            let model = actor.get("modelName").and_then(|v| v.as_str());
            match model {
                Some(m) => format!("{} (agent, {})", name, m),
                None => format!("{} (agent)", name),
            }
        }
        _ => "unknown".to_string(),
    }
}

/// Fetch comments from the Python API and return them in the simplified
/// shape suitable for agent consumption. Falls back to empty vec on error.
async fn fetch_comments_for_agent(document_id: &str) -> Vec<Value> {
    let url = format!("{}/api/documents/{}/comments", API_BASE, document_id);

    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
    {
        Ok(c) => c,
        Err(_) => return vec![],
    };

    let resp = match client.get(&url).send().await {
        Ok(r) => r,
        Err(_) => return vec![],
    };

    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return vec![],
    };

    let comments = match body.get("comments").and_then(|c| c.as_array()) {
        Some(arr) => arr,
        None => return vec![],
    };

    comments
        .iter()
        .map(|c| {
            let actor_str = format_actor(c.get("actor").unwrap_or(&Value::Null));
            let quoted_text = c
                .get("anchor")
                .and_then(|a| a.get("quotedText"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let thread: Vec<Value> = c
                .get("thread")
                .and_then(|t| t.as_array())
                .map(|replies| {
                    replies
                        .iter()
                        .map(|r| {
                            json!({
                                "author": format_actor(r.get("actor").unwrap_or(&Value::Null)),
                                "body": r.get("body").and_then(|v| v.as_str()).unwrap_or(""),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();

            json!({
                "author": actor_str,
                "quotedText": quoted_text,
                "body": c.get("body").and_then(|v| v.as_str()).unwrap_or(""),
                "thread": thread,
            })
        })
        .collect()
}

/// Post a new comment to the Python API. Returns the stored comment or an error value.
async fn post_comment_to_api(document_id: &str, comment: &Value) -> Result<Value, String> {
    let url = format!("{}/api/documents/{}/comments", API_BASE, document_id);

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .post(&url)
        .json(comment)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(body)
}

// ---------------------------------------------------------------------------
// JSON-RPC dispatch
// ---------------------------------------------------------------------------

async fn process_json_rpc(
    req: JsonRpcRequest,
    state: Arc<AppState>,
    document_id: Option<String>,
) -> Option<JsonRpcResponse> {
    if req.jsonrpc != "2.0" {
        return None;
    }

    let result = match req.method.as_str() {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "serverInfo": { "name": "insync-mcp", "version": "1.0.0" },
            "capabilities": { "tools": {} }
        }),

        "tools/list" => json!({
            "tools": [
                {
                    "name": "insync.documents.list",
                    "description": "List all documents visible to this agent in the workspace.",
                    "inputSchema": { "type": "object", "properties": {}, "required": [] }
                },
                {
                    "name": "insync.documents.read_markdown",
                    "description": "Read the current canonical state of a document as Markdown, including all open comments with their anchors and threads.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "documentId": { "type": "string", "description": "The document to read." }
                        },
                        "required": []
                    }
                },
                {
                    "name": "insync.documents.comment",
                    "description": "Add a comment to a document, optionally anchored to a specific quoted text selection.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "documentId": { "type": "string", "description": "Target document ID." },
                            "body": { "type": "string", "description": "The comment text." },
                            "quotedText": { "type": "string", "description": "Optional: exact text the comment is anchored to." },
                            "anchorText": { "type": "string", "description": "Optional: surrounding paragraph for context (up to ~120 chars)." }
                        },
                        "required": ["documentId", "body"]
                    }
                },
                {
                    "name": "insync.documents.propose_markdown_patch",
                    "description": "Propose an edit to the document using Markdown.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "documentId": { "type": "string" },
                            "proposed_markdown": { "type": "string" }
                        },
                        "required": ["proposed_markdown"]
                    }
                }
            ]
        }),

        "tools/call" => {
            if let Some(params) = req.params {
                let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
                let args = params.get("arguments");

                match name {
                    "insync.documents.list" => {
                        // Fetch document list from Python API
                        let url = format!("{}/api/documents", API_BASE);
                        let client = reqwest::Client::builder()
                            .timeout(std::time::Duration::from_secs(3))
                            .build();

                        let docs = match client {
                            Ok(c) => match c.get(&url).send().await {
                                Ok(r) => match r.json::<Value>().await {
                                    Ok(v) => v.get("documents").cloned().unwrap_or(json!([])),
                                    Err(_) => json!([]),
                                },
                                Err(_) => json!([]),
                            },
                            Err(_) => json!([]),
                        };

                        json!({
                            "content": [{
                                "type": "text",
                                "text": serde_json::to_string_pretty(&docs).unwrap_or_default()
                            }]
                        })
                    }

                    "insync.documents.read_markdown" => {
                        // Resolve documentId from args or query param
                        let doc_id = args
                            .and_then(|a| a.get("documentId"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                            .or_else(|| document_id.clone())
                            .unwrap_or_else(|| "launch-plan".to_string());

                        // Fetch markdown from Python API
                        let md_url = format!("{}/api/documents/{}", API_BASE, doc_id);
                        let client = reqwest::Client::builder()
                            .timeout(std::time::Duration::from_secs(3))
                            .build()
                            .unwrap();

                        let (workspace_id, metadata_available) =
                            match client.get(&md_url).send().await {
                                Ok(r) => match r.json::<Value>().await {
                                    Ok(v) => {
                                        let wid = v
                                            .get("document")
                                            .and_then(|d| d.get("workspaceId"))
                                            .and_then(|w| w.as_str())
                                            .unwrap_or("demo-workspace")
                                            .to_string();
                                        (wid, true)
                                    }
                                    Err(_) => ("demo-workspace".to_string(), false),
                                },
                                Err(_) => ("demo-workspace".to_string(), false),
                            };
                        let projection =
                            match document_gateway::read_markdown_projection(&state, &doc_id).await
                            {
                                Ok(projection) => projection,
                                Err(_) => return storage_failure(req.id),
                            };

                        // Fetch comments
                        let comments = fetch_comments_for_agent(&doc_id).await;

                        let agent_guidance = "Comments are anchored to specific text. \
The 'quotedText' field shows exactly which text each comment refers to. \
Read comments before proposing edits — they may contain context, decisions, or blockers.";

                        let response_obj = json!({
                            "workspaceId": workspace_id,
                            "documentId": doc_id,
                            "markdown": projection.markdown,
                            "markdownHash": projection.markdown_hash,
                            "comments": comments,
                            "metadataAvailable": metadata_available,
                            "markdownSource": projection.source,
                            "agentGuidance": agent_guidance,
                        });

                        json!({
                            "content": [{
                                "type": "text",
                                "text": serde_json::to_string_pretty(&response_obj).unwrap_or_default()
                            }]
                        })
                    }

                    "insync.documents.comment" => {
                        let args = match args {
                            Some(a) => a,
                            None => {
                                return Some(JsonRpcResponse {
                                    jsonrpc: "2.0".to_string(),
                                    id: req.id,
                                    result: Some(
                                        json!({ "isError": true, "content": [{ "type": "text", "text": "Missing arguments" }] }),
                                    ),
                                    error: None,
                                })
                            }
                        };

                        let doc_id = args
                            .get("documentId")
                            .and_then(|v| v.as_str())
                            .or_else(|| document_id.as_deref())
                            .unwrap_or("launch-plan")
                            .to_string();

                        let body_text = match args.get("body").and_then(|v| v.as_str()) {
                            Some(b) => b.to_string(),
                            None => {
                                return Some(JsonRpcResponse {
                                    jsonrpc: "2.0".to_string(),
                                    id: req.id,
                                    result: Some(
                                        json!({ "isError": true, "content": [{ "type": "text", "text": "Missing required field: body" }] }),
                                    ),
                                    error: None,
                                })
                            }
                        };

                        let quoted_text = args
                            .get("quotedText")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        let anchor_text = args
                            .get("anchorText")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());

                        let comment_id = format!("mcp-comment-{}", Uuid::new_v4());
                        let now = chrono_now_iso();

                        let anchor = match quoted_text {
                            Some(ref qt) => Some(json!({
                                "quotedText": qt,
                                "anchorText": anchor_text.as_deref().unwrap_or(qt.as_str()),
                                "anchorBlockId": null
                            })),
                            None => None,
                        };

                        let mut comment = json!({
                            "commentId": comment_id,
                            "workspaceId": "demo-workspace",
                            "documentId": doc_id,
                            "actor": {
                                "actorType": "agent",
                                "agentId": MCP_AGENT_ID,
                                "agentName": MCP_AGENT_NAME,
                                "modelName": MCP_MODEL_NAME
                            },
                            "body": body_text,
                            "status": "open",
                            "createdAt": now,
                            "thread": []
                        });

                        if let Some(a) = anchor {
                            comment["anchor"] = a;
                        }

                        match post_comment_to_api(&doc_id, &comment).await {
                            Ok(api_resp) => {
                                let stored =
                                    api_resp.get("comment").cloned().unwrap_or(comment.clone());
                                let result_obj = json!({
                                    "workspaceId": "demo-workspace",
                                    "documentId": doc_id,
                                    "status": "created",
                                    "comment": stored,
                                });
                                json!({
                                    "content": [{
                                        "type": "text",
                                        "text": serde_json::to_string_pretty(&result_obj).unwrap_or_default()
                                    }]
                                })
                            }
                            Err(e) => {
                                json!({
                                    "isError": true,
                                    "content": [{ "type": "text", "text": format!("Failed to post comment: {}", e) }]
                                })
                            }
                        }
                    }

                    "insync.documents.propose_markdown_patch" => {
                        if let Some(proposed) = args
                            .and_then(|a| a.get("proposed_markdown"))
                            .and_then(|p| p.as_str())
                        {
                            let doc_id = args
                                .and_then(|a| a.get("documentId"))
                                .and_then(|v| v.as_str())
                                .or(document_id.as_deref())
                                .unwrap_or("launch-plan");
                            let room_id = document_gateway::room_id_for_document(doc_id);
                            let room = match crate::get_or_create_room(&state, &room_id).await {
                                Ok(room) => room,
                                Err(_) => return storage_failure(req.id),
                            };
                            let doc = match room.write().await {
                                Ok(doc) => doc,
                                Err(_) => return storage_failure(req.id),
                            };
                            let xml = doc.get_or_insert_xml_fragment("default");
                            let map = doc.get_or_insert_map("proposals");
                            {
                                let mut txn = doc.transact_mut();
                                let current_markdown = xml.get_string(&txn);
                                let diff_instructions =
                                    patch::calculate_patch(&current_markdown, proposed);

                                use yrs::Map;
                                let proposal_id = format!("proposal_{}", Uuid::new_v4());

                                let proposal_json = json!({
                                    "id": proposal_id,
                                    "agentName": MCP_AGENT_NAME,
                                    "diff": diff_instructions
                                });

                                map.insert(
                                    &mut txn,
                                    proposal_id.as_str(),
                                    proposal_json.to_string(),
                                );
                            }
                            if doc.commit().await.is_err() {
                                return storage_failure(req.id);
                            }

                            json!({
                                "content": [{ "type": "text", "text": "Proposal received and sent to clients." }]
                            })
                        } else {
                            json!({ "isError": true, "content": [{ "type": "text", "text": "Missing proposed_markdown" }] })
                        }
                    }

                    _ => {
                        json!({ "isError": true, "content": [{ "type": "text", "text": "Tool not found" }] })
                    }
                }
            } else {
                json!({ "isError": true, "content": [{ "type": "text", "text": "Missing params" }] })
            }
        }

        _ => {
            return Some(JsonRpcResponse {
                jsonrpc: "2.0".to_string(),
                id: req.id,
                result: None,
                error: Some(json!({ "code": -32601, "message": "Method not found" })),
            })
        }
    };

    Some(JsonRpcResponse {
        jsonrpc: "2.0".to_string(),
        id: req.id,
        result: Some(result),
        error: None,
    })
}

/// Return the current UTC time as an ISO 8601 string without pulling in chrono.
/// Uses std::time to compute seconds since the Unix epoch and formats manually.
fn chrono_now_iso() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    // Simple conversion: days since epoch → year/month/day, plus time of day.
    // Good enough for an ISO timestamp in an MVP context.
    let s = secs % 86400;
    let days = secs / 86400;

    let h = s / 3600;
    let m = (s % 3600) / 60;
    let sec = s % 60;

    // Gregorian calendar calculation from days since 1970-01-01
    let mut year = 1970u64;
    let mut remaining = days;
    loop {
        let days_in_year = if is_leap(year) { 366 } else { 365 };
        if remaining < days_in_year {
            break;
        }
        remaining -= days_in_year;
        year += 1;
    }
    let months = [
        31u64,
        if is_leap(year) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 1u64;
    for &dim in &months {
        if remaining < dim {
            break;
        }
        remaining -= dim;
        month += 1;
    }
    let day = remaining + 1;

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, month, day, h, m, sec
    )
}

fn is_leap(y: u64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

fn storage_failure(id: Value) -> Option<JsonRpcResponse> {
    Some(JsonRpcResponse {
        jsonrpc: "2.0".into(),
        id,
        result: None,
        error: Some(json!({"code": -32000, "message":"canonical_storage_unavailable"})),
    })
}
