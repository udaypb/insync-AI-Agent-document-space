use axum::{
    extract::{Path, State},
    http::HeaderMap,
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use yrs::Transact;

use crate::{
    get_or_create_room,
    persistence::StorageError,
    patch,
    pm_transaction_compiler::{self, PreservationReport},
    yjs_projection, AppState,
};

const TIPTAP_FRAGMENT_NAME: &str = "default";

pub fn room_id_for_document(document_id: &str) -> String {
    if document_id.starts_with("insync-doc-") {
        document_id.to_string()
    } else {
        format!("insync-doc-{}", document_id)
    }
}

pub fn require_service_auth(headers: &HeaderMap) -> Option<impl IntoResponse> {
    let expected = std::env::var("INTERNAL_SERVICE_TOKEN").unwrap_or_default();
    let provided = headers
        .get("x-insync-service-token")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");

    if expected.is_empty() || provided.is_empty() || provided != expected {
        Some((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized_service" })),
        ))
    } else {
        None
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownProjection {
    pub document_id: String,
    pub room_id: String,
    pub projection: &'static str,
    pub source: &'static str,
    pub markdown: String,
    pub markdown_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preservation_report: Option<PreservationReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audit_diff: Option<Vec<patch::PatchInstruction>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyMarkdownProposalRequest {
    pub proposal_id: String,
    pub base_markdown_hash: String,
    pub next_markdown: String,
    pub actor: Option<Value>,
}

#[derive(Debug)]
pub enum ApplyMarkdownError {
    Storage(StorageError),
    StaleProposal {
        current_hash: String,
        expected_hash: String,
        current_markdown: String,
    },
    MetadataAffectingChange(pm_transaction_compiler::MetadataAffectingChange),
}

pub async fn read_markdown_projection(
    state: &Arc<AppState>,
    document_id: &str,
) -> Result<MarkdownProjection, StorageError> {
    let room_id = room_id_for_document(document_id);
    let room = get_or_create_room(state, &room_id).await?;
    let doc = room.read().await?;
    let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
    let txn = doc.transact();
    let rich_text = yjs_projection::xml_fragment_to_prosemirror(&xml, &txn);
    let markdown = insync_markdown_core::prosemirror_to_markdown(&rich_text);
    let markdown = normalize_markdown(markdown);

    Ok(MarkdownProjection {
        document_id: document_id.to_string(),
        room_id,
        projection: "markdown",
        source: "canonical_yjs_room",
        markdown_hash: markdown_hash(&markdown),
        markdown,
        preservation_report: None,
        audit_diff: None,
    })
}

pub async fn read_markdown_handler(
    State(state): State<Arc<AppState>>,
    Path(document_id): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(response) = require_service_auth(&headers) {
        return response.into_response();
    }
    let projection = match read_markdown_projection(&state, &document_id).await {
        Ok(projection) => projection,
        Err(error) => return error.into_response(),
    };

    Json(projection).into_response()
}

pub async fn apply_markdown_proposal_handler(
    State(state): State<Arc<AppState>>,
    Path(document_id): Path<String>,
    headers: HeaderMap,
    Json(payload): Json<ApplyMarkdownProposalRequest>,
) -> impl IntoResponse {
    if let Some(response) = require_service_auth(&headers) {
        return response.into_response();
    }
    match apply_markdown_proposal(&state, &document_id, payload).await {
        Ok(projection) => (
            StatusCode::OK,
            Json(json!({
                "status": "applied",
                "projection": projection,
            })),
        )
            .into_response(),
        Err(ApplyMarkdownError::Storage(error)) => error.into_response(),
        Err(ApplyMarkdownError::StaleProposal {
            current_hash,
            expected_hash,
            current_markdown,
        }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "proposal_stale",
                "currentMarkdownHash": current_hash,
                "expectedMarkdownHash": expected_hash,
                "currentMarkdown": current_markdown,
            })),
        )
            .into_response(),
        Err(ApplyMarkdownError::MetadataAffectingChange(change)) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "metadata_affecting_change",
                "message": "Markdown apply would replace blocks containing comments, anchors, authorship, tables, inline database nodes, or custom metadata.",
                "metadataChange": change,
            })),
        )
            .into_response(),
    }
}

pub async fn apply_markdown_proposal(
    state: &Arc<AppState>,
    document_id: &str,
    payload: ApplyMarkdownProposalRequest,
) -> Result<MarkdownProjection, ApplyMarkdownError> {
    let _proposal_id = &payload.proposal_id;
    let _actor = &payload.actor;
    let room_id = room_id_for_document(document_id);
    let room = get_or_create_room(state, &room_id)
        .await
        .map_err(ApplyMarkdownError::Storage)?;
    let projection = {
        let doc = room.write().await.map_err(ApplyMarkdownError::Storage)?;
        let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);

        let current_doc = {
            let txn = doc.transact();
            yjs_projection::xml_fragment_to_prosemirror(&xml, &txn)
        };
        let current_markdown =
            normalize_markdown(insync_markdown_core::prosemirror_to_markdown(&current_doc));
        let current_hash = markdown_hash(&current_markdown);
        if current_hash != payload.base_markdown_hash {
            return Err(ApplyMarkdownError::StaleProposal {
                current_hash,
                expected_hash: payload.base_markdown_hash,
                current_markdown,
            });
        }

        let next_markdown = normalize_markdown(payload.next_markdown);
        if next_markdown == current_markdown {
            let block_count = current_doc
                .get("content")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);

            return Ok(MarkdownProjection {
                document_id: document_id.to_string(),
                room_id,
                projection: "markdown",
                source: "canonical_yjs_room",
                markdown: current_markdown,
                markdown_hash: current_hash,
                preservation_report: Some(PreservationReport {
                    strategy: "noop_markdown_apply",
                    current_block_count: block_count,
                    next_block_count: block_count,
                    preserved_prefix_blocks: block_count,
                    preserved_suffix_blocks: 0,
                    removed_blocks: 0,
                    inserted_blocks: 0,
                    full_fragment_replaced: false,
                }),
                audit_diff: Some(Vec::new()),
            });
        }

        let next_doc = insync_markdown_core::markdown_to_prosemirror(&next_markdown);
        let report = {
            let mut txn = doc.transact_mut();
            let report = pm_transaction_compiler::try_apply_top_level_merge(
                &xml,
                &mut txn,
                &current_doc,
                &next_doc,
            )
            .map_err(ApplyMarkdownError::MetadataAffectingChange)?;
            report
        };
        let markdown = {
            let txn = doc.transact();
            normalize_markdown(insync_markdown_core::prosemirror_to_markdown(
                &yjs_projection::xml_fragment_to_prosemirror(&xml, &txn),
            ))
        };
        let projection = MarkdownProjection {
            document_id: document_id.to_string(),
            room_id,
            projection: "markdown",
            source: "canonical_yjs_room",
            markdown_hash: markdown_hash(&markdown),
            audit_diff: Some(patch::calculate_audit_patch(&current_markdown, &markdown)),
            markdown,
            preservation_report: Some(report),
        };
        doc.commit().await.map_err(ApplyMarkdownError::Storage)?;
        projection
    };

    Ok(projection)
}

fn normalize_markdown(markdown: String) -> String {
    markdown.replace("\r\n", "\n").trim_end().to_string()
}

pub fn markdown_hash(markdown: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(markdown.as_bytes());
    format!("sha256:{:x}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest;
    use tokio::sync::Mutex as TokioMutex;
    use yrs::{Text, Xml, XmlFragment};

    fn test_state() -> Arc<AppState> {
        Arc::new(AppState {
            snapshots: crate::persistence::SnapshotStore::Memory,
            rooms: TokioMutex::new(std::collections::HashMap::new()),
            mcp_sessions: TokioMutex::new(std::collections::HashMap::new()),
            http: reqwest::Client::new(),
            api_url: "http://localhost:4000".to_string(),
            s3: None,
            bucket_name: None,
        })
    }

    #[tokio::test]
    async fn applies_markdown_when_base_hash_matches() {
        let state = test_state();
        let initial = read_markdown_projection(&state, "doc-apply").await.unwrap();

        let result = apply_markdown_proposal(
            &state,
            "doc-apply",
            ApplyMarkdownProposalRequest {
                proposal_id: "prop-1".to_string(),
                base_markdown_hash: initial.markdown_hash,
                next_markdown: "# Launch Plan\n\n- Define beta users".to_string(),
                actor: None,
            },
        )
        .await
        .expect("apply should succeed");

        assert_eq!(result.markdown, "# Launch Plan\n\n- Define beta users");
        assert_eq!(result.markdown_hash, markdown_hash(&result.markdown));
        assert!(result.audit_diff.as_ref().is_some_and(|diff| diff.iter().any(|part| part.operation == "insert" && part.value.contains("Launch Plan"))));
    }

    #[tokio::test]
    async fn rejects_stale_base_hash() {
        let state = test_state();
        let err = apply_markdown_proposal(
            &state,
            "doc-stale",
            ApplyMarkdownProposalRequest {
                proposal_id: "prop-1".to_string(),
                base_markdown_hash: "sha256:not-current".to_string(),
                next_markdown: "# Stale".to_string(),
                actor: None,
            },
        )
        .await
        .expect_err("stale proposal should not apply");

        match err {
            ApplyMarkdownError::Storage(_) => panic!("unexpected storage error"),
            ApplyMarkdownError::StaleProposal {
                current_hash,
                expected_hash,
                current_markdown,
            } => {
                assert_eq!(current_hash, markdown_hash(""));
                assert_eq!(expected_hash, "sha256:not-current");
                assert_eq!(current_markdown, "");
            }
            ApplyMarkdownError::MetadataAffectingChange(_) => {
                panic!("expected stale proposal error")
            }
        }
    }

    #[tokio::test]
    async fn rejects_proposal_after_browser_yjs_edit() {
        let state = test_state();
        let room = get_or_create_room(&state, &room_id_for_document("doc-browser-stale"))
            .await
            .unwrap();
        {
            let doc = room.doc.write().await;
            let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
            let mut txn = doc.transact_mut();
            let paragraph = xml.push_back(&mut txn, yrs::XmlElementPrelim::empty("paragraph"));
            let text = paragraph.push_back(&mut txn, yrs::XmlTextPrelim::new(""));
            text.insert(&mut txn, 0, "Original text.");
        }

        let proposal_base = read_markdown_projection(&state, "doc-browser-stale")
            .await
            .unwrap();
        {
            let doc = room.doc.write().await;
            let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
            let mut txn = doc.transact_mut();
            xml.remove_range(&mut txn, 0, 1);
            let paragraph = xml.push_back(&mut txn, yrs::XmlElementPrelim::empty("paragraph"));
            let text = paragraph.push_back(&mut txn, yrs::XmlTextPrelim::new(""));
            text.insert(&mut txn, 0, "Browser changed this.");
        }

        let browser_projection = read_markdown_projection(&state, "doc-browser-stale")
            .await
            .unwrap();
        assert_eq!(browser_projection.markdown, "Browser changed this.");
        let err = apply_markdown_proposal(
            &state,
            "doc-browser-stale",
            ApplyMarkdownProposalRequest {
                proposal_id: "stale-after-browser".to_string(),
                base_markdown_hash: proposal_base.markdown_hash,
                next_markdown: "Agent proposed this.".to_string(),
                actor: None,
            },
        )
        .await
        .expect_err("proposal based on the old Yjs projection must be rejected");
        assert!(matches!(err, ApplyMarkdownError::StaleProposal { .. }));

        let after = read_markdown_projection(&state, "doc-browser-stale")
            .await
            .unwrap();
        assert_eq!(after.markdown, browser_projection.markdown);
        assert_eq!(after.markdown_hash, browser_projection.markdown_hash);
    }

    #[tokio::test]
    async fn proposal_accept_uses_top_level_merge_for_changed_middle_block() {
        let state = test_state();
        let initial = read_markdown_projection(&state, "doc-merge").await.unwrap();

        apply_markdown_proposal(
            &state,
            "doc-merge",
            ApplyMarkdownProposalRequest {
                proposal_id: "seed".to_string(),
                base_markdown_hash: initial.markdown_hash,
                next_markdown: "# Title\n\nKeep this.\n\nChange this.\n\nKeep tail.".to_string(),
                actor: None,
            },
        )
        .await
        .expect("seed should succeed");

        let before = read_markdown_projection(&state, "doc-merge").await.unwrap();
        let result = apply_markdown_proposal(
            &state,
            "doc-merge",
            ApplyMarkdownProposalRequest {
                proposal_id: "prop-merge".to_string(),
                base_markdown_hash: before.markdown_hash,
                next_markdown: "# Title\n\nKeep this.\n\nChanged.\n\nKeep tail.".to_string(),
                actor: None,
            },
        )
        .await
        .expect("apply should succeed");

        assert_eq!(
            result.markdown,
            "# Title\n\nKeep this.\n\nChanged.\n\nKeep tail."
        );
        let report = result
            .preservation_report
            .expect("preservation report returned");
        assert_eq!(report.strategy, "top_level_structural_merge");
        assert_eq!(report.preserved_prefix_blocks, 2);
        assert_eq!(report.preserved_suffix_blocks, 1);
        assert_eq!(report.removed_blocks, 1);
        assert_eq!(report.inserted_blocks, 1);
        assert!(!report.full_fragment_replaced);
    }

    #[tokio::test]
    async fn markdown_apply_rejects_metadata_affecting_changed_span() {
        let state = test_state();
        let room = get_or_create_room(&state, &room_id_for_document("doc-metadata"))
            .await
            .unwrap();
        {
            let doc = room.doc.write().await;
            let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
            let mut txn = doc.transact_mut();
            let paragraph = xml.push_back(&mut txn, yrs::XmlElementPrelim::empty("paragraph"));
            paragraph.insert_attribute(&mut txn, "blockId", "b-meta");
            paragraph.insert_attribute(&mut txn, "anchorId", "anchor-1");
            let text = paragraph.push_back(&mut txn, yrs::XmlTextPrelim::new(""));
            text.insert(&mut txn, 0, "Keep anchored text.");
        }

        let before = read_markdown_projection(&state, "doc-metadata")
            .await
            .unwrap();
        assert_eq!(before.markdown, "Keep anchored text.");

        let err = apply_markdown_proposal(
            &state,
            "doc-metadata",
            ApplyMarkdownProposalRequest {
                proposal_id: "prop-metadata".to_string(),
                base_markdown_hash: before.markdown_hash,
                next_markdown: "Replace anchored text.".to_string(),
                actor: None,
            },
        )
        .await
        .expect_err("metadata-affecting change should be rejected");

        match err {
            ApplyMarkdownError::Storage(_) => panic!("unexpected storage error"),
            ApplyMarkdownError::MetadataAffectingChange(change) => {
                assert_eq!(change.reason, "changed_span_contains_non_markdown_metadata");
                assert_eq!(change.changed_block_start, 0);
                assert_eq!(change.changed_block_count, 1);
            }
            ApplyMarkdownError::StaleProposal { .. } => {
                panic!("expected metadata-affecting error")
            }
        }

        let after = read_markdown_projection(&state, "doc-metadata")
            .await
            .unwrap();
        assert_eq!(after.markdown, "Keep anchored text.");
    }
}
