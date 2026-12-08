use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use yrs::{updates::decoder::Decode, Doc, Transact, Update};

use crate::{document_gateway::require_service_auth, patch, yjs_projection, AppState};

#[derive(Deserialize)]
pub struct DiffQuery {
    pub from: Option<String>, // S3 key for the base snapshot (empty doc if absent)
    pub to: String,           // S3 key for the target snapshot
}

/// Download a Yjs snapshot from S3 and return its binary contents.
async fn fetch_snapshot(
    s3: &aws_sdk_s3::Client,
    bucket: &str,
    key: &str,
) -> Result<Vec<u8>, String> {
    let resp = s3
        .get_object()
        .bucket(bucket)
        .key(key)
        .send()
        .await
        .map_err(|e| format!("s3 get_object failed: {}", e))?;

    let bytes = resp
        .body
        .collect()
        .await
        .map_err(|e| format!("s3 body collect failed: {}", e))?;

    Ok(bytes.into_bytes().to_vec())
}

/// Decode a Yjs snapshot binary into a markdown string.
fn snapshot_to_markdown(bytes: &[u8]) -> Result<String, String> {
    let doc = Doc::new();
    if !bytes.is_empty() {
        let update = Update::decode_v2(bytes).map_err(|e| format!("decode_v2 failed: {}", e))?;
        doc.transact_mut().apply_update(update);
    }
    let xml = doc.get_or_insert_xml_fragment("default");
    let txn = doc.transact();
    let rich = yjs_projection::xml_fragment_to_prosemirror(&xml, &txn);
    let md = insync_markdown_core::prosemirror_to_markdown(&rich)
        .replace("\r\n", "\n")
        .trim_end()
        .to_string();
    Ok(md)
}

pub async fn diff_handler(
    State(state): State<Arc<AppState>>,
    Path(document_id): Path<String>,
    Query(params): Query<DiffQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(response) = require_service_auth(&headers) {
        return response.into_response();
    }
    let (s3, bucket) = match (&state.s3, &state.bucket_name) {
        (Some(s3), Some(b)) => (s3, b.as_str()),
        _ => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "snapshot_storage_not_configured" })),
            )
                .into_response()
        }
    };

    // Fetch and decode the "to" snapshot (required)
    let to_bytes = match fetch_snapshot(s3, bucket, &params.to).await {
        Ok(b) => b,
        Err(e) => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "snapshot_not_found", "detail": e })),
            )
                .into_response()
        }
    };

    let to_markdown = match snapshot_to_markdown(&to_bytes) {
        Ok(md) => md,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "snapshot_decode_failed", "detail": e })),
            )
                .into_response()
        }
    };

    // Fetch and decode the "from" snapshot (empty doc if not provided)
    let from_markdown = if let Some(from_key) = &params.from {
        match fetch_snapshot(s3, bucket, from_key).await {
            Ok(bytes) => match snapshot_to_markdown(&bytes) {
                Ok(md) => md,
                Err(e) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": "base_snapshot_decode_failed", "detail": e })),
                    )
                        .into_response()
                }
            },
            Err(e) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "base_snapshot_not_found", "detail": e })),
                )
                    .into_response()
            }
        }
    } else {
        String::new() // base is empty doc — first ever snapshot
    };

    let diff = patch::calculate_patch(&from_markdown, &to_markdown);

    (
        StatusCode::OK,
        Json(json!({
            "documentId": document_id,
            "fromKey": params.from,
            "toKey": params.to,
            "diff": diff,
            "fromMarkdown": from_markdown,
            "toMarkdown": to_markdown,
        })),
    )
        .into_response()
}
