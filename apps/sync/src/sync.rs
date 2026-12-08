use axum::extract::ws::{Message, WebSocket};
use futures::{stream::StreamExt, SinkExt};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{ReadTxn, Transact, Update};

use crate::patch;
#[cfg(test)]
use crate::RoomState;

const AUDIT_DEBOUNCE_SECS: u64 = 5;

#[cfg(test)]
#[path = "sync_socket_tests.rs"]
mod socket_tests;

pub fn encode_sync_update_message(update: &[u8]) -> Vec<u8> {
    let mut msg = vec![0, 2];
    let mut val = update.len();
    while val >= 0b1000_0000 {
        msg.push((val as u8) | 0b1000_0000);
        val >>= 7;
    }
    msg.push(val as u8);
    msg.extend_from_slice(update);
    msg
}

/// Decode one bounded sync payload without overflowing on hostile varuint lengths.
fn sync_payload(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 3 || bytes[0] != 0 {
        return None;
    }
    let mut len = 0usize;
    for (index, byte) in bytes.iter().copied().enumerate().skip(2) {
        let shift = (index - 2).checked_mul(7)?;
        if shift >= usize::BITS as usize || (byte as usize & 0x7f) > (usize::MAX >> shift) {
            return None;
        }
        len |= (byte as usize & 0x7f) << shift;
        if byte & 0x80 == 0 {
            let start = index.checked_add(1)?;
            let end = start.checked_add(len)?;
            return (len > 0 && end == bytes.len()).then(|| &bytes[start..end]);
        }
    }
    None
}

pub(crate) fn audit_debounce_duration() -> tokio::time::Duration {
    #[cfg(test)]
    {
        tokio::time::Duration::from_millis(25)
    }
    #[cfg(not(test))]
    {
        tokio::time::Duration::from_secs(AUDIT_DEBOUNCE_SECS)
    }
}

#[derive(Debug, Deserialize)]
struct AuthFrame {
    #[serde(rename = "type")]
    frame_type: String,
    token: String,
    #[serde(rename = "userId")]
    _user_id: Option<String>,
    #[serde(rename = "editorInstanceId")]
    editor_instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocketIdentity {
    pub actor_id: String,
    pub display_name: String,
    pub actor_type: String,
    pub role: Option<String>,
    pub can_write: bool,
    /// Server-authenticated actor snapshot, carried unchanged into edit history.
    pub audit_actor: Option<serde_json::Value>,
}

/// Validate the auth token against the Python API.
/// Returns identity on success, None if invalid/unreachable.
async fn validate_token(
    http: &reqwest::Client,
    api_url: &str,
    token: &str,
    document_id: &str,
) -> Option<SocketIdentity> {
    let url = format!(
        "{}/internal/validate-token?documentId={}",
        api_url, document_id
    );
    let resp = http
        .get(&url)
        .timeout(std::time::Duration::from_secs(2))
        .header("Authorization", format!("Bearer {}", token))
        .send()
        .await
        .ok()?;

    if !resp.status().is_success() {
        return None;
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ValidateResp {
        display_name: Option<String>,
        actor_type: Option<String>,
        user_id: Option<String>,
        role: Option<String>,
        can_read: Option<bool>,
        can_write: Option<bool>,
        actor: Option<serde_json::Value>,
    }

    let body: ValidateResp = resp.json().await.ok()?;
    // Older internal auth fixtures omit canRead; an explicit denial is never
    // compatible with a live document connection, even with a successful status.
    if body.can_read == Some(false) {
        return None;
    }
    Some(SocketIdentity {
        actor_id: body.user_id?,
        display_name: body.display_name.unwrap_or_else(|| "Unknown".to_string()),
        actor_type: body.actor_type.unwrap_or_else(|| "human".to_string()),
        role: body.role,
        can_write: body.can_write.unwrap_or(false),
        audit_actor: body.actor,
    })
}

/// Extract document_id from a room_id like "insync-doc-{documentId}".
fn document_id_from_room(room_id: &str) -> Option<String> {
    room_id.strip_prefix("insync-doc-").map(|s| s.to_string())
}

/// Recheck every data transfer because an open socket may outlive its grant.
/// Read-only users remain connected; write permission is checked at mutation.
async fn current_read_identity(
    http: &reqwest::Client,
    api_url: &str,
    token: &str,
    document_id: &str,
    original: &SocketIdentity,
) -> Option<SocketIdentity> {
    let current = validate_token(http, api_url, token, document_id).await?;
    (current.actor_id == original.actor_id && current.actor_type == original.actor_type)
        .then_some(current)
}

fn project_markdown(doc: &yrs::Doc) -> String {
    let xml = doc.get_or_insert_xml_fragment("default");
    let txn = doc.transact();
    let rich = crate::yjs_projection::xml_fragment_to_prosemirror(&xml, &txn);
    insync_markdown_core::prosemirror_to_markdown(&rich)
        .replace("\r\n", "\n")
        .trim_end()
        .to_string()
}

/// Find the section title and character offset of the first changed line in the markdown.
/// Walks backwards from the changed line to find the nearest heading.
pub(crate) fn locate_change(
    markdown: &str,
    diff: &[patch::PatchInstruction],
) -> (Option<String>, Option<usize>, Option<usize>) {
    // Find the new_index of the first non-equal change
    let first_change = diff.iter().find(|d| d.operation != "equal");
    let change_line = match first_change {
        Some(d) => d.new_index.or(d.old_index).unwrap_or(0),
        None => return (None, None, None),
    };

    let lines: Vec<&str> = markdown.lines().collect();

    // Walk backwards from change_line to find the nearest heading
    let section_title = lines[..change_line.min(lines.len())]
        .iter()
        .rev()
        .find(|l| l.starts_with('#'))
        .map(|l| l.trim_start_matches('#').trim().to_string());

    // Compute character offset to the changed line
    let char_offset: usize = lines
        .iter()
        .take(change_line)
        .map(|l| l.len() + 1) // +1 for newline
        .sum();

    (section_title, Some(char_offset), Some(change_line))
}

/// Post an edit audit event to the Python API.
/// Returns the eventId assigned by Python (used as the S3 snapshot key suffix).
pub(crate) async fn post_edit_audit(
    http: &reqwest::Client,
    api_url: &str,
    document_id: &str,
    identity: &SocketIdentity,
    action: Option<&str>,
    section_title: Option<String>,
    char_offset: Option<usize>,
    line_index: Option<usize>,
    bucket_id: &str,
    bucket_version: u64,
    diff: Option<&[patch::PatchInstruction]>,
    status: Option<&str>,
    snapshot_key: Option<&str>,
) -> Option<String> {
    let url = format!("{}/internal/documents/{}/edit-event", api_url, document_id);
    let service_token = match std::env::var("INTERNAL_SERVICE_TOKEN") {
        Ok(token) if !token.is_empty() => token,
        _ => {
            eprintln!("audit post disabled: INTERNAL_SERVICE_TOKEN is not configured");
            return None;
        }
    };
    let compact_diff = diff.map(|items| {
        items
            .iter()
            .filter(|item| item.operation != "equal")
            .collect::<Vec<_>>()
    });
    let body = serde_json::json!({
        "actorType": identity.actor_type,
        "actorId": identity.actor_id,
        "displayName": identity.display_name,
        "actor": identity.audit_actor,
        "action": action,
        "bucketId": bucket_id,
        "sessionId": bucket_id,
        "bucketVersion": bucket_version,
        "diff": compact_diff,
        "status": status,
        "snapshotKey": snapshot_key,
        "location": {
            "sectionTitle": section_title,
            "charOffset": char_offset,
            "lineIndex": line_index,
        },
    });
    for attempt in 1..=3 {
        match http
            .post(&url)
            .header("x-insync-service-token", &service_token)
            .timeout(tokio::time::Duration::from_secs(3))
            .json(&body)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                let json: serde_json::Value = resp.json().await.unwrap_or_default();
                return json["eventId"].as_str().map(|s| s.to_string());
            }
            Ok(resp) => {
                eprintln!(
                    "audit post failed for {} on attempt {}: HTTP {}",
                    document_id,
                    attempt,
                    resp.status()
                );
            }
            Err(e) => {
                eprintln!(
                    "audit post failed for {} on attempt {}: {}",
                    document_id, attempt, e
                );
            }
        }
        if attempt < 3 {
            tokio::time::sleep(tokio::time::Duration::from_millis(150 * attempt)).await;
        }
    }
    None
}

/// Upload a history snapshot using the caller's immutable bucket-version key.
pub(crate) async fn upload_snapshot(
    s3: &aws_sdk_s3::Client,
    bucket: &str,
    key: &str,
    data: Vec<u8>,
) -> bool {
    match tokio::time::timeout(
        std::time::Duration::from_secs(3),
        s3.put_object()
            .bucket(bucket)
            .key(key)
            .body(data.into())
            .send(),
    )
    .await
    {
        Ok(Ok(_)) => true,
        Ok(Err(e)) => {
            eprintln!("snapshot upload failed for {}: {}", key, e);
            false
        }
        Err(_) => {
            eprintln!("snapshot upload timed out for {}", key);
            false
        }
    }
}

pub(crate) fn summarize_diff(diff: &[patch::PatchInstruction]) -> String {
    diff.iter()
        .rev()
        .find(|item| item.operation == "insert" && !item.value.trim().is_empty())
        .or_else(|| {
            diff.iter()
                .rev()
                .find(|item| item.operation == "delete" && !item.value.trim().is_empty())
        })
        .map(|item| {
            let prefix = if item.operation == "insert" {
                "Added"
            } else {
                "Removed"
            };
            let value = item.value.trim();
            let mut excerpt: String = value.chars().take(60).collect();
            if value.chars().count() > 60 {
                excerpt.push('\u{2026}');
            }
            format!("{}: \"{}\"", prefix, excerpt)
        })
        .unwrap_or_else(|| "Edited the document.".to_string())
}

#[cfg(test)]
async fn schedule_audit_flush(
    room: Arc<RoomState>,
    _room_id: String,
    identity: SocketIdentity,
    editor_instance_id: String,
    before_markdown: String,
    after_markdown: String,
    snapshot_bytes: Vec<u8>,
    _http: reqwest::Client,
    _api_url: String,
    _s3: Option<aws_sdk_s3::Client>,
    _bucket_name: Option<String>,
) {
    room.write()
        .await
        .unwrap()
        .commit_with_audit(crate::audit::AuditEdit {
            identity,
            editor_instance_id,
            before: before_markdown,
            after: after_markdown,
            snapshot: snapshot_bytes,
        })
        .await
        .unwrap();
}

pub async fn handle_socket(mut socket: WebSocket, state: Arc<crate::AppState>, room_id: String) {
    let http = state.http.clone();
    let api_url = state.api_url.clone();
    let document_id = match document_id_from_room(&room_id) {
        Some(id) => id,
        None => return,
    };
    let authenticated_editor = tokio::time::timeout(tokio::time::Duration::from_secs(5), async {
        while let Some(Ok(message)) = socket.next().await {
            let Message::Text(text) = message else {
                // No document state is sent or accepted before authentication.
                continue;
            };
            let frame = serde_json::from_str::<AuthFrame>(&text).ok()?;
            if frame.frame_type != "auth" || frame.editor_instance_id.is_empty() {
                return None;
            }
            let identity = validate_token(&http, &api_url, &frame.token, &document_id).await?;
            return Some((identity, frame.editor_instance_id, frame.token));
        }
        None
    })
    .await
    .ok()
    .flatten();
    let Some((identity, editor_instance_id, token)) = authenticated_editor else {
        return;
    };

    let Ok(room) = crate::get_or_create_room(&state, &room_id).await else {
        return;
    };
    // Subscribe before taking the snapshot: edits after it must be queued for this
    // socket, including edits arriving while the initial frames are sent.
    let mut rx = room.tx.subscribe();

    // Send the current server state first. The browser sends its initial Yjs
    // sync frame before our auth frame, and this server deliberately discards
    // all document frames until auth completes. Sending a full authenticated
    // update here prevents server-seeded API/MCP documents from rendering as an
    // empty local IndexedDB document on first browser mount.
    let Ok(doc_read) = room.read().await else {
        return;
    };
    let (full_update, state_vector) = {
        let txn = doc_read.transact();
        (
            txn.encode_state_as_update_v1(&yrs::StateVector::default()),
            txn.state_vector().encode_v1(),
        )
    };
    let full_update_msg = encode_sync_update_message(&full_update);
    // Send Sync Step 1 from the same snapshot so reconnect can contribute local state.

    drop(doc_read);
    let mut msg = vec![0, 0];
    let mut val = state_vector.len();
    while val >= 0b1000_0000 {
        msg.push((val as u8) | 0b1000_0000);
        val >>= 7;
    }
    msg.push(val as u8);
    msg.extend_from_slice(&state_vector);

    let (mut sender, mut receiver) = socket.split();

    for frame in [full_update_msg, msg] {
        // Room hydration, lock acquisition and the previous send can take time.
        // Do not release snapshots using only the original handshake grant.
        if current_read_identity(&http, &api_url, &token, &document_id, &identity)
            .await
            .is_none()
        {
            return;
        }
        if sender.send(Message::Binary(frame.into())).await.is_err() {
            return;
        }
    }

    let tx = room.tx.clone();

    let send_http = http.clone();
    let send_api_url = api_url.clone();
    let send_token = token.clone();
    let send_document_id = document_id.clone();
    let send_identity = identity.clone();
    let send_room = room.clone();
    // Document updates and awareness both require current read access. A failed
    // check ends this task and cooperatively stops receives without cancelling
    // an already-authorized durable checkpoint.
    let send_task = tokio::spawn(async move {
        loop {
            let msg = match rx.recv().await {
                Ok(msg) => msg,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    // Replace the lost document deltas with canonical CRDT state.
                    // Subscribe BEFORE the snapshot so concurrent/later commits
                    // remain queued. Old awareness is ephemeral and can be dropped.
                    rx = send_room.tx.subscribe();
                    let Ok(doc) = send_room.read().await else {
                        break;
                    };
                    let update = doc
                        .transact()
                        .encode_state_as_update_v1(&yrs::StateVector::default());
                    encode_sync_update_message(&update)
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            // Revalidate after any snapshot lock wait, including lag recovery.
            if current_read_identity(
                &send_http,
                &send_api_url,
                &send_token,
                &send_document_id,
                &send_identity,
            )
            .await
            .is_none()
            {
                break;
            }
            if sender.send(Message::Binary(msg.into())).await.is_err() {
                break;
            }
        }
    });

    let room_clone = room.clone();
    let http_clone = http.clone();
    let api_url_clone = api_url.clone();

    // Stop only between frames. Aborting during checkpoint I/O would fence an
    // entire room on an ordinary browser disconnect or outbound lag.
    let (stop_receive, mut stopping) = tokio::sync::watch::channel(false);
    // Spawn task to receive from this socket
    let recv_task = tokio::spawn(async move {
        loop {
            let message = tokio::select! {
                biased;
                _ = stopping.changed() => break,
                message = receiver.next() => message,
            };
            let Some(Ok(msg)) = message else {
                break;
            };
            let bytes = match msg {
                Message::Binary(b) => b,
                Message::Ping(_) | Message::Pong(_) => continue,
                Message::Close(_) => break,
                _ => continue,
            };

            // Apply Update to local Doc if it's an Update message (0, 2) or Sync Step 2 (0, 1).
            // Sync Step 2 can carry offline edits during reconnect, so audit it
            // when it changes the projected document.
            let is_sync_step2 = bytes.len() > 2 && bytes[0] == 0 && bytes[1] == 1;
            let is_update = bytes.len() > 2 && bytes[0] == 0 && (bytes[1] == 2 || is_sync_step2);
            if is_update {
                let Some(update_bytes) = sync_payload(&bytes) else {
                    continue;
                };
                {
                    let Ok(doc_guard) = room_clone.write().await else {
                        break;
                    };
                    // Waiting for a durable writer may take time. Revalidate the
                    // current grant only after that wait, before any mutation.
                    if *stopping.borrow() {
                        break;
                    }
                    let Some(current_identity) = current_read_identity(
                        &http_clone,
                        &api_url_clone,
                        &token,
                        &document_id,
                        &identity,
                    )
                    .await
                    else {
                        break;
                    };
                    if *stopping.borrow() {
                        break;
                    }
                    if !identity.can_write || !current_identity.can_write {
                        // Viewers (including downgraded editors) send Step2 in
                        // their normal handshake. Ignore its payload without
                        // disconnecting their authorized receive-only socket.
                        if is_sync_step2 {
                            continue;
                        }
                        break;
                    }
                    let before_markdown = project_markdown(&doc_guard);
                    let Ok(update) = Update::decode_v1(update_bytes) else {
                        continue;
                    };
                    doc_guard.transact_mut().apply_update(update);
                    let after_markdown = project_markdown(&doc_guard);
                    let snapshot_bytes = doc_guard
                        .transact()
                        .encode_state_as_update_v2(&yrs::StateVector::default());
                    // Attribution and Yjs are committed in one checkpoint
                    // before any broadcast. A replayed/no-op update adds no bucket.
                    if doc_guard
                        .commit_with_audit(crate::audit::AuditEdit {
                            identity: current_identity,
                            editor_instance_id: editor_instance_id.clone(),
                            before: before_markdown,
                            after: after_markdown,
                            snapshot: snapshot_bytes,
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            } else if bytes.first().copied() != Some(0) {
                // A revoked reader must not keep publishing awareness or other
                // non-document frames to authorized room members.
                if current_read_identity(
                    &http_clone,
                    &api_url_clone,
                    &token,
                    &document_id,
                    &identity,
                )
                .await
                .is_none()
                    || *stopping.borrow()
                {
                    break;
                }
                let _ = tx.send(bytes.to_vec());
            }
        }
    });

    finish_socket_tasks(send_task, recv_task, stop_receive).await;
}

pub(crate) async fn finish_socket_tasks(
    mut send_task: tokio::task::JoinHandle<()>,
    mut recv_task: tokio::task::JoinHandle<()>,
    stop_receive: tokio::sync::watch::Sender<bool>,
) {
    tokio::select! {
        _ = (&mut send_task) => {
            let _ = stop_receive.send(true);
            let _ = recv_task.await;
        },
        _ = (&mut recv_task) => send_task.abort(),
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::State,
        routing::{get, post},
        Json, Router,
    };
    use serde_json::{json, Value};
    use tokio::sync::Mutex;

    #[test]
    fn sync_payload_rejects_malformed_lengths_without_panicking() {
        let mut overflow = vec![0, 2];
        overflow.extend([0x80; 10]);
        overflow.push(0);
        for invalid in [
            overflow,
            vec![0, 2, 5, 1],
            vec![0, 2, 0],
            vec![0, 2, 1, 7, 8],
            vec![0, 2, 0x80],
        ] {
            assert!(sync_payload(&invalid).is_none());
        }
        let update = vec![42; 16_384];
        let encoded = encode_sync_update_message(&update);
        assert_eq!(sync_payload(&encoded), Some(update.as_slice()));
    }

    #[test]
    fn locate_change_finds_section_and_offset() {
        let markdown = "# Introduction\n\nSome text.\n\n# Features\n\nOld line\n";
        let new_markdown = "# Introduction\n\nSome text.\n\n# Features\n\nNew line added\n";
        let diff = patch::calculate_patch(markdown, new_markdown);
        let (section, char_offset, line_index) = locate_change(new_markdown, &diff);
        assert_eq!(section.as_deref(), Some("Features"));
        assert!(char_offset.is_some());
        assert_eq!(line_index, Some(6));
    }

    #[test]
    fn locate_change_no_heading_returns_none_section() {
        let old = "line one\n";
        let new = "line one\nline two\n";
        let diff = patch::calculate_patch(old, new);
        let (section, char_offset, _) = locate_change(new, &diff);
        assert!(section.is_none());
        assert!(char_offset.is_some());
    }

    #[test]
    fn locate_change_empty_diff_returns_none() {
        let md = "no changes\n";
        let diff = patch::calculate_patch(md, md);
        let (section, char_offset, line_index) = locate_change(md, &diff);
        assert!(section.is_none());
        assert!(char_offset.is_none());
        assert!(line_index.is_none());
    }

    #[test]
    fn summary_truncation_is_unicode_safe() {
        let old = "";
        let new = format!("{}\n", "文".repeat(80));
        let diff = patch::calculate_patch(old, &new);
        let summary = summarize_diff(&diff);
        assert!(summary.starts_with("Added: \""));
        assert!(summary.contains('\u{2026}'));
    }

    #[test]
    fn summary_prefers_latest_inserted_hunk() {
        let diff = vec![
            patch::PatchInstruction {
                operation: "insert".to_string(),
                old_index: None,
                new_index: Some(1),
                value: "old history content\n".to_string(),
            },
            patch::PatchInstruction {
                operation: "equal".to_string(),
                old_index: Some(1),
                new_index: Some(2),
                value: "middle\n".to_string(),
            },
            patch::PatchInstruction {
                operation: "insert".to_string(),
                old_index: None,
                new_index: Some(3),
                value: "new line with different content\n".to_string(),
            },
        ];

        assert_eq!(
            summarize_diff(&diff),
            "Added: \"new line with different content\"",
        );
    }

    async fn capture_edit_event(
        State(events): State<Arc<Mutex<Vec<Value>>>>,
        Json(payload): Json<Value>,
    ) -> Json<Value> {
        events.lock().await.push(payload);
        Json(json!({"eventId": "event-1"}))
    }

    async fn audit_test_server() -> (String, Arc<Mutex<Vec<Value>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route(
                "/internal/documents/:document_id/edit-event",
                post(capture_edit_event),
            )
            .with_state(events.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{}", address), events)
    }

    fn audit_test_room() -> Arc<RoomState> {
        let (tx, _) = tokio::sync::broadcast::channel(8);
        Arc::new(RoomState {
            persistence: crate::persistence::RoomPersistence::memory(),
            doc: Arc::new(tokio::sync::RwLock::new(yrs::Doc::new())),
            tx,
            audit: Mutex::new(crate::RoomAuditState {
                edit_buckets: std::collections::HashMap::new(),
            }),
        })
    }

    #[tokio::test]
    async fn open_socket_rechecks_read_access_identity_and_write_downgrades() {
        use axum::http::{HeaderMap, StatusCode};
        let response = Arc::new(Mutex::new((
            StatusCode::OK,
            json!({"userId":"user-a","actorType":"human","canRead":true,"canWrite":true}),
        )));
        let state = response.clone();
        let app = Router::new().route(
            "/internal/validate-token",
            get(
                move |headers: HeaderMap,
                      axum::extract::Query(query): axum::extract::Query<
                    std::collections::HashMap<String, String>,
                >| {
                    let state = state.clone();
                    async move {
                        assert_eq!(query.get("documentId").map(String::as_str), Some("doc-1"));
                        assert_eq!(headers["authorization"], "Bearer token");
                        let (status, body) = state.lock().await.clone();
                        (status, Json(body))
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api_url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let identity = SocketIdentity {
            actor_id: "user-a".into(),
            display_name: "User A".into(),
            actor_type: "human".into(),
            role: None,
            can_write: true,
            audit_actor: None,
        };
        let http = reqwest::Client::new();
        assert!(
            current_read_identity(&http, &api_url, "token", "doc-1", &identity)
                .await
                .unwrap()
                .can_write
        );

        // A role downgrade preserves reading but immediately removes writes.
        // Older internal auth fixtures may omit canRead and remain supported.
        for body in [
            json!({"userId":"user-a","actorType":"human","canRead":true,"canWrite":false}),
            json!({"userId":"user-a","actorType":"human","canWrite":false}),
        ] {
            *response.lock().await = (StatusCode::OK, body);
            let current = current_read_identity(&http, &api_url, "token", "doc-1", &identity)
                .await
                .expect("authorized viewer must retain read access");
            assert!(!current.can_write);
        }

        for (status, body) in [
            (
                StatusCode::FORBIDDEN,
                json!({"error":"document_access_forbidden"}),
            ),
            (StatusCode::UNAUTHORIZED, json!({"error":"token_expired"})),
            (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({"error":"unavailable"}),
            ),
            (
                StatusCode::OK,
                json!({"userId":"user-a","actorType":"human","canRead":false,"canWrite":true}),
            ),
            (
                StatusCode::OK,
                json!({"userId":"other-user","actorType":"human","canRead":true,"canWrite":true}),
            ),
            (
                StatusCode::OK,
                json!({"userId":"user-a","actorType":"agent","canRead":true,"canWrite":true}),
            ),
            (StatusCode::OK, json!({"canRead":true,"canWrite":true})),
            (StatusCode::OK, json!(["malformed identity"])),
        ] {
            *response.lock().await = (status, body.clone());
            assert!(
                current_read_identity(&http, &api_url, "token", "doc-1", &identity)
                    .await
                    .is_none(),
                "unexpected access for {status}: {body}"
            );
        }
        server.abort();
        let _ = server.await;
        assert!(
            current_read_identity(&http, &api_url, "token", "doc-1", &identity)
                .await
                .is_none()
        );
    }

    #[tokio::test]
    async fn debounce_and_actor_buckets_are_isolated() {
        assert_eq!(AUDIT_DEBOUNCE_SECS, 5);
        std::env::set_var("INTERNAL_SERVICE_TOKEN", "test-service-token");
        let (api_url, events) = audit_test_server().await;
        let room = audit_test_room();
        let http = reqwest::Client::new();
        let user_a = SocketIdentity {
            actor_id: "user-a".to_string(),
            display_name: "User A".to_string(),
            actor_type: "human".to_string(),
            role: None,
            can_write: true,
            audit_actor: None,
        };
        let user_b = SocketIdentity {
            actor_id: "user-b".to_string(),
            display_name: "User B".to_string(),
            actor_type: "human".to_string(),
            role: None,
            can_write: true,
            audit_actor: None,
        };

        schedule_audit_flush(
            room.clone(),
            "insync-doc-doc-1".to_string(),
            user_a.clone(),
            "page-a".to_string(),
            "base\n".to_string(),
            "base\nA1\n".to_string(),
            Vec::new(),
            http.clone(),
            api_url.clone(),
            None,
            None,
        )
        .await;
        tokio::time::sleep(tokio::time::Duration::from_millis(10)).await;
        assert!(events.lock().await.is_empty());

        schedule_audit_flush(
            room.clone(),
            "insync-doc-doc-1".to_string(),
            user_b,
            "page-b".to_string(),
            "base\nA1\n".to_string(),
            "base\nA1\nB1\n".to_string(),
            Vec::new(),
            http.clone(),
            api_url.clone(),
            None,
            None,
        )
        .await;
        schedule_audit_flush(
            room.clone(),
            "insync-doc-doc-1".to_string(),
            user_a,
            "page-a".to_string(),
            "base\nA1\nB1\n".to_string(),
            "base\nA1\nB1\nA2\n".to_string(),
            Vec::new(),
            http.clone(),
            api_url.clone(),
            None,
            None,
        )
        .await;

        tokio::time::sleep(audit_debounce_duration()).await;
        let delivery_state = crate::AppState {
            snapshots: crate::persistence::SnapshotStore::Memory,
            rooms: Mutex::new(Default::default()),
            mcp_sessions: Mutex::new(Default::default()),
            http,
            api_url,
            s3: None,
            bucket_name: None,
        };
        crate::audit::deliver_room(&delivery_state, "insync-doc-doc-1", &room).await;
        let captured = events.lock().await.clone();
        assert_eq!(captured.len(), 3);
        let a_events: Vec<_> = captured.iter().filter(|event| event["actorId"] == "user-a").collect();
        assert_eq!(a_events.len(), 2, "intervening actor rotates the first actor's bucket");
        let changed: Vec<String> = a_events.iter().flat_map(|event| event["diff"].as_array().unwrap().iter())
            .filter(|part| part["operation"] != "equal")
            .filter_map(|part| part["value"].as_str().map(str::to_string)).collect();
        assert!(changed.iter().any(|value| value.contains("A1")));
        assert!(changed.iter().any(|value| value.contains("A2")));
        assert!(!changed.iter().any(|value| value.contains("B1")));
        assert!(a_events.iter().all(|event| event["bucketVersion"] == 1));
        assert!(captured.iter().all(|event| event["status"] == "done"));
    }

    #[tokio::test]
    async fn agent_edit_audit_forwards_verified_persona_and_integration() {
        std::env::set_var("INTERNAL_SERVICE_TOKEN", "test-service-token");
        let (api_url, events) = audit_test_server().await;
        let identity = SocketIdentity {
            actor_id: "prof-123".to_string(),
            display_name: "Research persona".to_string(),
            actor_type: "agent".to_string(),
            role: None,
            can_write: true,
            audit_actor: Some(json!({
                "actorType": "agent",
                "agentId": "prof-123",
                "displayName": "Research persona",
                "connectionId": "conn-456",
                "connectionCreatedAt": "2026-11-01T10:00:00Z",
                "agentProfileId": "prof-123",
                "personaName": "Research persona",
                "integrationType": "connector"
            })),
        };
        post_edit_audit(
            &reqwest::Client::new(),
            &api_url,
            "doc-1",
            &identity,
            Some("Edited the document."),
            None,
            None,
            None,
            "bucket-1",
            1,
            None,
            Some("done"),
            None,
        )
        .await;
        let captured = events.lock().await;
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0]["actor"]["connectionId"], "conn-456");
        assert_eq!(captured[0]["actor"]["agentProfileId"], "prof-123");
        assert_eq!(captured[0]["actor"]["personaName"], "Research persona");
    }
}
