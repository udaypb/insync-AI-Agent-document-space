use axum::{
    extract::{Path, State},
    http::HeaderMap,
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::Arc;
use uuid::Uuid;
use yrs::{
    types::{text::YChange, Attrs},
    Any, Out, Text, Transact, Xml, XmlFragment, XmlFragmentRef, XmlOut,
};

use crate::{
    document_gateway::{markdown_hash, require_service_auth, room_id_for_document},
    get_or_create_room,
    patch,
    persistence::StorageError,
    yjs_projection, AppState,
};

const TIPTAP_FRAGMENT_NAME: &str = "default";
const BLOCK_ID_ATTR: &str = "blockId";

// ── Public types ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    /// Stable top-level ProseMirror/Yjs block id, stored in attrs.blockId.
    pub block_id: String,
    pub index: usize,
    pub r#type: String,
    pub markdown: String,
    /// SHA-256 of the block's markdown. Pass as expectedFingerprint in edit-block
    /// to get optimistic-concurrency protection.
    pub fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockEditPreservationReport {
    pub strategy: &'static str,
    pub block_id: String,
    pub block_index: usize,
    pub text_only_same_block: bool,
    pub replaced_top_level_block: bool,
    pub carried_forward_attribute_count: usize,
    pub carried_forward_attribute_keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockEditOutcome {
    pub blocks: Vec<Block>,
    pub preservation_report: BlockEditPreservationReport,
    pub audit_diff: Vec<patch::PatchInstruction>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockAppendOutcome {
    pub blocks: Vec<Block>,
    pub audit_diff: Vec<patch::PatchInstruction>,
}

fn markdown_from_nodes(nodes: &[Value]) -> String {
    insync_markdown_core::prosemirror_to_markdown(&json!({ "type": "doc", "content": nodes }))
        .replace("\r\n", "\n")
        .trim_end()
        .to_string()
}

#[derive(Debug)]
pub enum EditBlockError {
    Storage(StorageError),
    NotFound {
        block_index: usize,
        block_count: usize,
    },
    Stale {
        block_index: usize,
        expected: String,
        current: String,
        current_block: Block,
    },
    MissingFingerprint,
    EmptyContent,
    MetadataAffectingChange {
        block_index: usize,
        block_id: String,
        reason: &'static str,
    },
}

#[derive(Debug)]
pub enum AppendError {
    Storage(StorageError),
    EmptyContent,
}

// ── Shared logic ──────────────────────────────────────────────────────────────

/// Convert an ordered slice of ProseMirror nodes into Block structs.
pub fn nodes_to_blocks(nodes: &[Value]) -> Vec<Block> {
    nodes
        .iter()
        .enumerate()
        .map(|(index, node)| {
            let block_type = node
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let fake_doc = json!({ "type": "doc", "content": [node] });
            let markdown = insync_markdown_core::prosemirror_to_markdown(&fake_doc)
                .replace("\r\n", "\n")
                .trim_end()
                .to_string();
            let fingerprint = markdown_hash(&markdown);
            Block {
                block_id: block_id_from_node(node).unwrap_or_else(|| index.to_string()),
                index,
                r#type: block_type,
                markdown,
                fingerprint,
            }
        })
        .collect()
}

fn block_id_from_node(node: &Value) -> Option<String> {
    node.get("attrs")
        .and_then(Value::as_object)
        .and_then(|attrs| attrs.get(BLOCK_ID_ATTR))
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .map(ToString::to_string)
}

fn new_block_id() -> String {
    format!("b{}", Uuid::new_v4().simple())
}

fn ensure_block_ids(xml: &impl XmlFragment, txn: &mut yrs::TransactionMut) {
    let len = xml.len(txn);
    for index in 0..len {
        let Some(XmlOut::Element(element)) = xml.get(txn, index) else {
            continue;
        };
        let has_block_id = element
            .attributes(txn)
            .any(|(key, value)| &*key == BLOCK_ID_ATTR && !value.trim().is_empty());
        if !has_block_id {
            element.insert_attribute(txn, BLOCK_ID_ATTR, new_block_id());
        }
    }
}

fn read_pm_nodes_from_xml(xml: &XmlFragmentRef, txn: &impl yrs::ReadTxn) -> Vec<Value> {
    let pm = yjs_projection::xml_fragment_to_prosemirror(xml, txn);
    pm.get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn node_has_non_markdown_metadata(node: &Value) -> bool {
    let node_type = node.get("type").and_then(Value::as_str).unwrap_or("");
    if matches!(
        node_type,
        "table" | "tableRow" | "tableCell" | "tableHeader" | "inlineDatabase" | "anchor"
    ) {
        return true;
    }

    if let Some(attrs) = node.get("attrs").and_then(Value::as_object) {
        for key in attrs.keys() {
            let allowed = key == BLOCK_ID_ATTR
                || matches!(
                    (node_type, key.as_str()),
                    ("heading", "level")
                        | ("taskItem", "checked")
                        | ("textStyle", "color")
                        | ("textStyle", "fontFamily")
                        | ("paragraph", "textAlign")
                        | ("heading", "textAlign")
                );
            if !allowed {
                return true;
            }
        }
    }

    if let Some(marks) = node.get("marks").and_then(Value::as_array) {
        for mark in marks {
            let mark_type = mark.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(mark_type, "commentMark" | "authorship" | "linePermalink") {
                return true;
            }
            if mark
                .get("attrs")
                .and_then(Value::as_object)
                .is_some_and(|attrs| !attrs.is_empty())
            {
                return true;
            }
        }
    }

    node.get("content")
        .and_then(Value::as_array)
        .is_some_and(|children| children.iter().any(node_has_non_markdown_metadata))
}

fn yjs_block_has_non_markdown_metadata(
    xml: &XmlFragmentRef,
    txn: &impl yrs::ReadTxn,
    block_index: usize,
) -> bool {
    xml.get(txn, block_index as u32)
        .is_some_and(|node| yjs_out_has_non_markdown_metadata(node, txn))
}

fn yjs_out_has_non_markdown_metadata(node: XmlOut, txn: &impl yrs::ReadTxn) -> bool {
    match node {
        XmlOut::Element(element) => yjs_element_has_non_markdown_metadata(&element, txn),
        XmlOut::Text(text) => yjs_text_has_non_markdown_metadata(&text, txn),
        XmlOut::Fragment(fragment) => fragment
            .children(txn)
            .any(|child| yjs_out_has_non_markdown_metadata(child, txn)),
    }
}

fn yjs_element_has_non_markdown_metadata(
    element: &yrs::XmlElementRef,
    txn: &impl yrs::ReadTxn,
) -> bool {
    let tag = element.tag().to_string();
    if matches!(
        tag.as_str(),
        "table" | "tableRow" | "tableCell" | "tableHeader" | "inlineDatabase" | "anchor"
    ) {
        return true;
    }
    if element
        .attributes(txn)
        .any(|(key, _)| !is_allowed_markdown_element_attr(&tag, key.as_ref()))
    {
        return true;
    }
    element
        .children(txn)
        .any(|child| yjs_out_has_non_markdown_metadata(child, txn))
}

fn yjs_text_has_non_markdown_metadata(text: &yrs::XmlTextRef, txn: &impl yrs::ReadTxn) -> bool {
    text.diff(txn, YChange::identity).into_iter().any(|diff| {
        diff.attributes.as_deref().is_some_and(|attrs| {
            attrs
                .keys()
                .any(|key| !is_allowed_markdown_text_attr(key.as_ref()))
        })
    })
}

fn is_allowed_markdown_element_attr(tag: &str, key: &str) -> bool {
    key == BLOCK_ID_ATTR
        || matches!(
            (tag, key),
            ("heading", "level")
                | ("taskItem", "checked")
                | ("textStyle", "color")
                | ("textStyle", "fontFamily")
                | ("paragraph", "textAlign")
                | ("heading", "textAlign")
        )
}

fn is_allowed_markdown_text_attr(key: &str) -> bool {
    matches!(
        key,
        "bold" | "strong" | "b" | "italic" | "em" | "i" | "code" | "strike" | "s" | "link"
    )
}

/// Read the current ProseMirror node list for a document.
async fn read_pm_nodes(
    state: &Arc<AppState>,
    document_id: &str,
) -> Result<Vec<Value>, StorageError> {
    let room_id = room_id_for_document(document_id);
    let room = get_or_create_room(state, &room_id).await?;
    let doc = room.write().await?;
    let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
    let nodes = {
        let mut txn = doc.transact_mut();
        ensure_block_ids(&xml, &mut txn);
        read_pm_nodes_from_xml(&xml, &txn)
    };
    doc.commit().await?;
    Ok(nodes)
}

/// Core edit-block logic, shared between the HTTP handler and tests.
pub async fn apply_block_edit(
    state: &Arc<AppState>,
    document_id: &str,
    block_index: usize,
    next_markdown: &str,
    expected_fingerprint: Option<&str>,
) -> Result<Vec<Block>, EditBlockError> {
    apply_block_edit_with_report(
        state,
        document_id,
        block_index,
        next_markdown,
        expected_fingerprint,
    )
    .await
    .map(|outcome| outcome.blocks)
}

pub async fn apply_block_edit_by_id_with_report(
    state: &Arc<AppState>,
    document_id: &str,
    block_id: &str,
    next_markdown: &str,
    expected_fingerprint: Option<&str>,
) -> Result<BlockEditOutcome, EditBlockError> {
    apply_block_edit_impl(
        state,
        document_id,
        BlockTarget::StableId(block_id.to_string()),
        next_markdown,
        expected_fingerprint,
    )
    .await
}

/// Core edit-block logic with an internal preservation report for compiler tests.
pub async fn apply_block_edit_with_report(
    state: &Arc<AppState>,
    document_id: &str,
    block_index: usize,
    next_markdown: &str,
    expected_fingerprint: Option<&str>,
) -> Result<BlockEditOutcome, EditBlockError> {
    apply_block_edit_impl(
        state,
        document_id,
        BlockTarget::Index(block_index),
        next_markdown,
        expected_fingerprint,
    )
    .await
}

enum BlockTarget {
    Index(usize),
    StableId(String),
}

async fn apply_block_edit_impl(
    state: &Arc<AppState>,
    document_id: &str,
    target: BlockTarget,
    next_markdown: &str,
    expected_fingerprint: Option<&str>,
) -> Result<BlockEditOutcome, EditBlockError> {
    let room_id = room_id_for_document(document_id);
    let room = get_or_create_room(state, &room_id)
        .await
        .map_err(EditBlockError::Storage)?;

    // Hold the write lock for the entire validate + write sequence to prevent TOCTOU.
    let doc = room.write().await.map_err(EditBlockError::Storage)?;
    let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
    let (new_nodes, preservation_report, audit_diff) = {
        let mut txn = doc.transact_mut();
        ensure_block_ids(&xml, &mut txn);

        let current_pm_nodes = read_pm_nodes_from_xml(&xml, &txn);
        let before_markdown = markdown_from_nodes(&current_pm_nodes);
        let current_blocks = nodes_to_blocks(&current_pm_nodes);
        let block_index = match target {
            BlockTarget::Index(index) => index,
            BlockTarget::StableId(block_id) => current_blocks
                .iter()
                .find(|block| block.block_id == block_id)
                .map(|block| block.index)
                .unwrap_or(current_blocks.len()),
        };

        // Validate index
        if block_index >= current_blocks.len() {
            return Err(EditBlockError::NotFound {
                block_index,
                block_count: current_blocks.len(),
            });
        }

        let Some(expected) = expected_fingerprint else {
            return Err(EditBlockError::MissingFingerprint);
        };
        let current_fp = &current_blocks[block_index].fingerprint;
        if current_fp != expected {
            return Err(EditBlockError::Stale {
                block_index,
                expected: expected.to_string(),
                current: current_fp.clone(),
                current_block: current_blocks[block_index].clone(),
            });
        }

        // Parse replacement markdown into ProseMirror nodes
        let next_markdown = next_markdown.replace("\r\n", "\n");
        let next_markdown = next_markdown.trim_end();
        if next_markdown.is_empty() {
            return Err(EditBlockError::EmptyContent);
        }
        let next_pm = insync_markdown_core::markdown_to_prosemirror(next_markdown);
        let next_nodes = next_pm
            .get("content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        if next_nodes.is_empty() {
            return Err(EditBlockError::EmptyContent);
        }

        let preservation_report = match try_apply_text_only_same_block_replacement(
            &xml,
            &mut txn,
            block_index,
            &current_blocks[block_index].block_id,
            &current_pm_nodes[block_index],
            &next_nodes,
        ) {
            Ok(report) => report,
            Err(fallback_reason) => {
                if node_has_non_markdown_metadata(&current_pm_nodes[block_index])
                    || yjs_block_has_non_markdown_metadata(&xml, &txn, block_index)
                {
                    return Err(EditBlockError::MetadataAffectingChange {
                        block_index,
                        block_id: current_blocks[block_index].block_id.clone(),
                        reason: fallback_reason,
                    });
                }

                // Structural fallback: remove just the target element and insert replacement(s).
                xml.remove_range(&mut txn, block_index as u32, 1);
                for (i, node) in next_nodes.iter().enumerate() {
                    yjs_projection::insert_node_to_fragment_at(
                        &xml,
                        &mut txn,
                        node,
                        (block_index + i) as u32,
                    );
                }
                BlockEditPreservationReport {
                    strategy: "block_replace",
                    block_id: current_blocks[block_index].block_id.clone(),
                    block_index,
                    text_only_same_block: false,
                    replaced_top_level_block: true,
                    carried_forward_attribute_count: 0,
                    carried_forward_attribute_keys: Vec::new(),
                    fallback_reason: Some(fallback_reason),
                }
            }
        };

        let new_nodes = read_pm_nodes_from_xml(&xml, &txn);
        let audit_diff = patch::calculate_audit_patch(&before_markdown, &markdown_from_nodes(&new_nodes));
        (new_nodes, preservation_report, audit_diff)
    };
    doc.commit().await.map_err(EditBlockError::Storage)?;

    Ok(BlockEditOutcome {
        blocks: nodes_to_blocks(&new_nodes),
        preservation_report,
        audit_diff,
    })
}

fn metadata_affecting_report(
    block_index: usize,
    block_id: String,
    reason: &'static str,
) -> BlockEditPreservationReport {
    BlockEditPreservationReport {
        strategy: "metadata_affecting_change",
        block_id,
        block_index,
        text_only_same_block: false,
        replaced_top_level_block: false,
        carried_forward_attribute_count: 0,
        carried_forward_attribute_keys: Vec::new(),
        fallback_reason: Some(reason),
    }
}

fn try_apply_text_only_same_block_replacement(
    xml: &impl XmlFragment,
    txn: &mut yrs::TransactionMut,
    block_index: usize,
    block_id: &str,
    current_node: &Value,
    next_nodes: &[Value],
) -> Result<BlockEditPreservationReport, &'static str> {
    if next_nodes.len() != 1 {
        return Err("replacement_changes_block_count");
    }

    let next_node = &next_nodes[0];
    if current_node.get("type") != next_node.get("type") {
        return Err("replacement_changes_block_type");
    }
    if attrs_without_block_id(current_node) != attrs_without_block_id(next_node) {
        return Err("replacement_changes_block_attrs");
    }

    let Some((current_text, current_marks)) = single_text_leaf(current_node) else {
        return Err("current_block_not_single_text_leaf");
    };
    let Some((next_text, next_marks)) = single_text_leaf(next_node) else {
        return Err("next_block_not_single_text_leaf");
    };
    if current_marks != next_marks {
        return Err("replacement_changes_text_marks");
    }
    if current_text == next_text {
        return Err("replacement_text_unchanged");
    }

    let XmlOut::Element(target_element) = xml
        .get(txn, block_index as u32)
        .ok_or("target_block_missing_from_yjs")?
    else {
        return Err("target_block_is_not_element");
    };
    if target_element.len(txn) != 1 {
        return Err("target_block_has_multiple_yjs_children");
    }

    let XmlOut::Text(target_text) = target_element
        .get(txn, 0)
        .ok_or("target_text_missing_from_yjs")?
    else {
        return Err("target_child_is_not_text");
    };

    let (current_yjs_text, attrs, attr_keys) =
        single_yjs_text_run(&target_text, txn).ok_or("target_text_not_single_yjs_run")?;
    if current_yjs_text != current_text {
        return Err("target_text_does_not_match_projection");
    }

    let len = target_text.len(txn);
    if len > 0 {
        target_text.remove_range(txn, 0, len);
    }
    if attrs.is_empty() {
        target_text.insert(txn, 0, next_text);
    } else {
        target_text.insert_with_attributes(txn, 0, next_text, attrs);
    }

    Ok(BlockEditPreservationReport {
        strategy: "text_only_same_block_carry_forward",
        block_id: block_id.to_string(),
        block_index,
        text_only_same_block: true,
        replaced_top_level_block: false,
        carried_forward_attribute_count: attr_keys.len(),
        carried_forward_attribute_keys: attr_keys,
        fallback_reason: None,
    })
}

fn single_text_leaf(node: &Value) -> Option<(&str, Option<&Value>)> {
    let content = node.get("content").and_then(Value::as_array)?;
    if content.len() != 1 {
        return None;
    }
    let text_node = &content[0];
    if text_node.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    Some((
        text_node.get("text").and_then(Value::as_str).unwrap_or(""),
        text_node.get("marks"),
    ))
}

fn attrs_without_block_id(node: &Value) -> Value {
    let mut attrs = node
        .get("attrs")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    attrs.remove(BLOCK_ID_ATTR);
    Value::Object(attrs)
}

fn single_yjs_text_run(
    text: &yrs::XmlTextRef,
    txn: &impl yrs::ReadTxn,
) -> Option<(String, Attrs, Vec<String>)> {
    let mut text_value = String::new();
    let mut attrs = Attrs::new();
    let mut attr_keys = BTreeSet::new();
    let mut saw_text_run = false;

    for diff in text.diff(txn, YChange::identity) {
        let chunk = match diff.insert {
            Out::Any(Any::String(value)) => value.to_string(),
            Out::Any(value) => value.to_string(),
            _ => return None,
        };
        if chunk.is_empty() {
            continue;
        }
        if saw_text_run {
            return None;
        }
        saw_text_run = true;
        text_value.push_str(&chunk);
        if let Some(diff_attrs) = diff.attributes {
            attrs = *diff_attrs;
            attr_keys.extend(attrs.keys().map(|key| key.to_string()));
        }
    }

    Some((text_value, attrs, attr_keys.into_iter().collect()))
}

/// Core append logic.
pub async fn apply_block_append(
    state: &Arc<AppState>,
    document_id: &str,
    next_markdown: &str,
) -> Result<Vec<Block>, AppendError> {
    Ok(apply_block_append_with_report(state, document_id, next_markdown).await?.blocks)
}

pub async fn apply_block_append_with_report(
    state: &Arc<AppState>,
    document_id: &str,
    next_markdown: &str,
) -> Result<BlockAppendOutcome, AppendError> {
    let next_markdown = next_markdown.replace("\r\n", "\n");
    let next_markdown = next_markdown.trim_end();
    if next_markdown.is_empty() {
        return Err(AppendError::EmptyContent);
    }
    let next_pm = insync_markdown_core::markdown_to_prosemirror(next_markdown);
    let next_nodes = next_pm
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    if next_nodes.is_empty() {
        return Err(AppendError::EmptyContent);
    }

    let room_id = room_id_for_document(document_id);
    let room = get_or_create_room(state, &room_id)
        .await
        .map_err(AppendError::Storage)?;

    let (new_nodes, audit_diff) = {
        let doc = room.write().await.map_err(AppendError::Storage)?;
        let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);

        // Surgical write: push new nodes after the last existing element.
        // No clear — existing Yjs elements are untouched, so WebSocket clients
        // receive only the delta for the appended blocks.
        let nodes = {
            let mut txn = doc.transact_mut();
            ensure_block_ids(&xml, &mut txn);
            let before_nodes = read_pm_nodes_from_xml(&xml, &txn);
            for node in &next_nodes {
                yjs_projection::push_node_to_fragment(&xml, &mut txn, node);
            }
            ensure_block_ids(&xml, &mut txn);

            let after_nodes = read_pm_nodes_from_xml(&xml, &txn);
            let audit_diff = patch::calculate_audit_patch(&markdown_from_nodes(&before_nodes), &markdown_from_nodes(&after_nodes));
            (after_nodes, audit_diff)
        };
        doc.commit().await.map_err(AppendError::Storage)?;
        nodes
    };

    Ok(BlockAppendOutcome { blocks: nodes_to_blocks(&new_nodes), audit_diff })
}

// ── HTTP handlers ─────────────────────────────────────────────────────────────

pub async fn read_blocks_handler(
    State(state): State<Arc<AppState>>,
    Path(document_id): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(response) = require_service_auth(&headers) {
        return response.into_response();
    }
    let nodes = match read_pm_nodes(&state, &document_id).await {
        Ok(nodes) => nodes,
        Err(error) => return error.into_response(),
    };
    let blocks = nodes_to_blocks(&nodes);
    Json(json!({
        "documentId": document_id,
        "blockCount": blocks.len(),
        "blocks": blocks,
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditBlockRequest {
    pub next_markdown: String,
    pub expected_fingerprint: Option<String>,
}

pub async fn edit_block_handler(
    State(state): State<Arc<AppState>>,
    Path((document_id, block_index)): Path<(String, usize)>,
    headers: HeaderMap,
    Json(payload): Json<EditBlockRequest>,
) -> impl IntoResponse {
    if let Some(response) = require_service_auth(&headers) {
        return response.into_response();
    }
    match apply_block_edit_with_report(
        &state,
        &document_id,
        block_index,
        &payload.next_markdown,
        payload.expected_fingerprint.as_deref(),
    )
    .await
    {
        Ok(blocks) => (
            StatusCode::OK,
            Json(json!({
                "status": "applied",
                "editedBlockIndex": block_index,
                "editedBlockId": blocks.preservation_report.block_id,
                "blockCount": blocks.blocks.len(),
                "blocks": blocks.blocks,
                "preservationReport": blocks.preservation_report,
                "auditDiff": blocks.audit_diff,
            })),
        )
            .into_response(),
        Err(EditBlockError::Storage(error)) => error.into_response(),
        Err(EditBlockError::NotFound { block_index, block_count }) => (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "block_not_found",
                "blockIndex": block_index,
                "blockCount": block_count,
            })),
        )
            .into_response(),
        Err(EditBlockError::Stale { block_index, expected, current, current_block }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "block_changed",
                "blockIndex": block_index,
                "expectedFingerprint": expected,
                "currentFingerprint": current,
                "currentBlock": current_block,
                "message": "Block was modified since you read it. Re-read blocks and retry with the current fingerprint.",
            })),
        )
            .into_response(),
        Err(EditBlockError::MissingFingerprint) => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "expected_fingerprint_required",
                "message": "expectedFingerprint is required for block replacement. Call read_blocks and retry with the current block fingerprint.",
            })),
        )
            .into_response(),
        Err(EditBlockError::EmptyContent) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({
                "error": "empty_content",
                "message": "nextMarkdown produced no content blocks.",
            })),
        )
            .into_response(),
        Err(EditBlockError::MetadataAffectingChange {
            block_index,
            block_id,
            reason,
        }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "metadata_affecting_change",
                "blockId": block_id,
                "blockIndex": block_index,
                "preservationReport": metadata_affecting_report(block_index, block_id, reason),
                "message": "This edit could remove comments, anchors, authorship, tables, inline databases, or custom metadata. Use a reviewed proposal or explicit destructive-confirmation flow.",
            })),
        )
            .into_response(),
    }
}

pub async fn edit_block_by_id_handler(
    State(state): State<Arc<AppState>>,
    Path((document_id, block_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(payload): Json<EditBlockRequest>,
) -> impl IntoResponse {
    if let Some(response) = require_service_auth(&headers) {
        return response.into_response();
    }
    match apply_block_edit_by_id_with_report(
        &state,
        &document_id,
        &block_id,
        &payload.next_markdown,
        payload.expected_fingerprint.as_deref(),
    )
    .await
    {
        Ok(outcome) => (
            StatusCode::OK,
            Json(json!({
                "status": "applied",
                "editedBlockId": block_id,
                "editedBlockIndex": outcome.preservation_report.block_index,
                "blockCount": outcome.blocks.len(),
                "blocks": outcome.blocks,
                "preservationReport": outcome.preservation_report,
                "auditDiff": outcome.audit_diff,
            })),
        )
            .into_response(),
        Err(EditBlockError::Storage(error)) => error.into_response(),
        Err(EditBlockError::NotFound { block_count, .. }) => (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "block_not_found",
                "blockId": block_id,
                "blockCount": block_count,
            })),
        )
            .into_response(),
        Err(EditBlockError::Stale { block_index, expected, current, current_block }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "block_changed",
                "blockId": block_id,
                "blockIndex": block_index,
                "expectedFingerprint": expected,
                "currentFingerprint": current,
                "currentBlock": current_block,
                "message": "Block was modified since you read it. Re-read blocks and retry with the current fingerprint.",
            })),
        )
            .into_response(),
        Err(EditBlockError::MissingFingerprint) => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "expected_fingerprint_required",
                "message": "expectedFingerprint is required for block replacement. Call read_blocks and retry with the current block fingerprint.",
            })),
        )
            .into_response(),
        Err(EditBlockError::EmptyContent) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({
                "error": "empty_content",
                "message": "nextMarkdown produced no content blocks.",
            })),
        )
            .into_response(),
        Err(EditBlockError::MetadataAffectingChange {
            block_index,
            block_id,
            reason,
        }) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "metadata_affecting_change",
                "blockId": block_id,
                "blockIndex": block_index,
                "preservationReport": metadata_affecting_report(block_index, block_id, reason),
                "message": "This edit could remove comments, anchors, authorship, tables, inline databases, or custom metadata. Use a reviewed proposal or explicit destructive-confirmation flow.",
            })),
        )
            .into_response(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendBlockRequest {
    pub next_markdown: String,
}

pub async fn append_block_handler(
    State(state): State<Arc<AppState>>,
    Path(document_id): Path<String>,
    headers: HeaderMap,
    Json(payload): Json<AppendBlockRequest>,
) -> impl IntoResponse {
    if let Some(response) = require_service_auth(&headers) {
        return response.into_response();
    }
    match apply_block_append_with_report(&state, &document_id, &payload.next_markdown).await {
        Ok(outcome) => (
            StatusCode::OK,
            Json(json!({
                "status": "applied",
                "blockCount": outcome.blocks.len(),
                "blocks": outcome.blocks,
                "auditDiff": outcome.audit_diff,
            })),
        )
            .into_response(),
        Err(AppendError::Storage(error)) => error.into_response(),
        Err(AppendError::EmptyContent) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({
                "error": "empty_content",
                "message": "nextMarkdown produced no content blocks.",
            })),
        )
            .into_response(),
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document_gateway::{
        apply_markdown_proposal, read_markdown_projection, ApplyMarkdownProposalRequest,
    };
    use tokio::sync::Mutex as TokioMutex;
    use tokio::time::{timeout, Duration};
    use yrs::{
        types::Attrs, updates::decoder::Decode, Doc, ReadTxn, Transact, Update, XmlElementPrelim,
        XmlFragment, XmlTextPrelim,
    };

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

    /// Seed a document with known markdown content via the existing proposal path.
    async fn seed(state: &Arc<AppState>, doc_id: &str, markdown: &str) {
        let initial = read_markdown_projection(state, doc_id).await.unwrap();
        apply_markdown_proposal(
            state,
            doc_id,
            ApplyMarkdownProposalRequest {
                proposal_id: "seed".to_string(),
                base_markdown_hash: initial.markdown_hash,
                next_markdown: markdown.to_string(),
                actor: None,
            },
        )
        .await
        .expect("seed should succeed");
    }

    async fn get_blocks_for(state: &Arc<AppState>, doc_id: &str) -> Vec<Block> {
        let nodes = read_pm_nodes(state, doc_id).await.unwrap();
        nodes_to_blocks(&nodes)
    }

    fn sync_update_payload(message: &[u8]) -> Option<&[u8]> {
        if message.len() <= 2 || message[0] != 0 || message[1] != 2 {
            return None;
        }

        let mut i = 2;
        let mut len: usize = 0;
        let mut shift = 0;
        while i < message.len() {
            let b = message[i];
            len |= ((b & 0x7f) as usize) << shift;
            i += 1;
            shift += 7;
            if b < 0x80 {
                break;
            }
        }

        (len > 0 && i + len <= message.len()).then_some(&message[i..i + len])
    }

    fn markdown_from_doc(doc: &Doc) -> String {
        let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
        let txn = doc.transact();
        let rich = yjs_projection::xml_fragment_to_prosemirror(&xml, &txn);
        insync_markdown_core::prosemirror_to_markdown(&rich)
            .replace("\r\n", "\n")
            .trim_end()
            .to_string()
    }

    async fn seed_single_paragraph_with_attrs(
        state: &Arc<AppState>,
        doc_id: &str,
        text: &str,
        attrs: Attrs,
    ) {
        let room_id = room_id_for_document(doc_id);
        let room = get_or_create_room(state, &room_id).await.unwrap();
        let doc = room.doc.write().await;
        let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
        let mut txn = doc.transact_mut();
        let paragraph = xml.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text_ref = paragraph.push_back(&mut txn, XmlTextPrelim::new(""));
        text_ref.insert_with_attributes(&mut txn, 0, text, attrs);
    }

    async fn first_text_attr_keys(state: &Arc<AppState>, doc_id: &str) -> Vec<String> {
        let room_id = room_id_for_document(doc_id);
        let room = get_or_create_room(state, &room_id).await.unwrap();
        let doc = room.doc.read().await;
        let xml = doc.get_or_insert_xml_fragment(TIPTAP_FRAGMENT_NAME);
        let txn = doc.transact();
        let XmlOut::Element(paragraph) = xml.get(&txn, 0).expect("paragraph exists") else {
            panic!("expected paragraph element");
        };
        let XmlOut::Text(text_ref) = paragraph.get(&txn, 0).expect("text exists") else {
            panic!("expected text node");
        };
        let mut keys = BTreeSet::new();
        for diff in text_ref.diff(&txn, YChange::identity) {
            if let Some(attrs) = diff.attributes {
                keys.extend(attrs.keys().map(|key| key.to_string()));
            }
        }
        keys.into_iter().collect()
    }

    // ── read-blocks ───────────────────────────────────────────────────────────

    #[tokio::test]
    async fn empty_doc_returns_zero_blocks() {
        let state = test_state();
        let blocks = get_blocks_for(&state, "empty-doc").await;
        assert_eq!(blocks.len(), 0);
    }

    #[tokio::test]
    async fn reads_correct_block_types_and_count() {
        let state = test_state();
        seed(&state, "read-types", "# Title\n\nFirst.\n\nSecond.").await;
        let blocks = get_blocks_for(&state, "read-types").await;
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0].r#type, "heading");
        assert_eq!(blocks[1].r#type, "paragraph");
        assert_eq!(blocks[2].r#type, "paragraph");
    }

    #[tokio::test]
    async fn block_ids_are_stable_attrs() {
        let state = test_state();
        seed(&state, "read-ids", "# A\n\nB\n\nC").await;
        let blocks = get_blocks_for(&state, "read-ids").await;
        assert!(blocks.iter().all(|block| block.block_id.starts_with('b')));
        assert_eq!(blocks[0].block_id.len(), 33);
        assert_ne!(blocks[0].block_id, blocks[1].block_id);

        let reread = get_blocks_for(&state, "read-ids").await;
        assert_eq!(blocks[0].block_id, reread[0].block_id);
        assert_eq!(blocks[1].block_id, reread[1].block_id);
        assert_eq!(blocks[2].block_id, reread[2].block_id);
    }

    #[tokio::test]
    async fn full_document_merge_preserves_unchanged_block_ids() {
        let state = test_state();
        seed(
            &state,
            "proposal-id-preservation",
            "# Title\n\nKeep prefix.\n\nChange middle.\n\nKeep suffix.",
        )
        .await;
        let before_blocks = get_blocks_for(&state, "proposal-id-preservation").await;
        let before_projection = read_markdown_projection(&state, "proposal-id-preservation")
            .await
            .unwrap();

        let result = apply_markdown_proposal(
            &state,
            "proposal-id-preservation",
            ApplyMarkdownProposalRequest {
                proposal_id: "replace-middle".to_string(),
                base_markdown_hash: before_projection.markdown_hash,
                next_markdown: "# Title\n\nKeep prefix.\n\nChanged middle.\n\nKeep suffix."
                    .to_string(),
                actor: None,
            },
        )
        .await
        .expect("proposal apply should succeed");

        let after_blocks = get_blocks_for(&state, "proposal-id-preservation").await;
        assert_eq!(after_blocks.len(), before_blocks.len());
        assert_eq!(after_blocks[0].block_id, before_blocks[0].block_id);
        assert_eq!(after_blocks[1].block_id, before_blocks[1].block_id);
        assert_ne!(after_blocks[2].block_id, before_blocks[2].block_id);
        assert_eq!(after_blocks[3].block_id, before_blocks[3].block_id);
        assert_eq!(after_blocks[2].markdown, "Changed middle.");

        let report = result.preservation_report.expect("report returned");
        assert_eq!(report.preserved_prefix_blocks, 2);
        assert_eq!(report.preserved_suffix_blocks, 1);
        assert_eq!(report.removed_blocks, 1);
        assert_eq!(report.inserted_blocks, 1);
        assert!(!report.full_fragment_replaced);
    }

    #[tokio::test]
    async fn markdown_projection_noop_apply_preserves_simple_block_ids() {
        let state = test_state();
        seed(
            &state,
            "projection-noop",
            "# Launch Plan\n\nKeep the projection stable.\n\n> Keep review notes close.\n\n```ts\nconst ready = true;\n```",
        )
        .await;

        let before_blocks = get_blocks_for(&state, "projection-noop").await;
        let before_projection = read_markdown_projection(&state, "projection-noop")
            .await
            .unwrap();

        let result = apply_markdown_proposal(
            &state,
            "projection-noop",
            ApplyMarkdownProposalRequest {
                proposal_id: "noop".to_string(),
                base_markdown_hash: before_projection.markdown_hash.clone(),
                next_markdown: before_projection.markdown.clone(),
                actor: None,
            },
        )
        .await
        .expect("no-op projection apply should succeed");

        let after_blocks = get_blocks_for(&state, "projection-noop").await;
        assert_eq!(result.markdown, before_projection.markdown);
        assert_eq!(result.markdown_hash, before_projection.markdown_hash);
        assert_eq!(
            after_blocks
                .iter()
                .map(|block| &block.block_id)
                .collect::<Vec<_>>(),
            before_blocks
                .iter()
                .map(|block| &block.block_id)
                .collect::<Vec<_>>()
        );

        let report = result.preservation_report.expect("report returned");
        assert_eq!(report.preserved_prefix_blocks, before_blocks.len());
        assert_eq!(report.removed_blocks, 0);
        assert_eq!(report.inserted_blocks, 0);
        assert!(!report.full_fragment_replaced);
    }

    #[tokio::test]
    async fn mixed_list_noop_apply_preserves_block_ids_without_broadcast() {
        let state = test_state();
        seed(
            &state,
            "mixed-list-noop",
            "# Launch Plan\n\n- Define **beta** users\n  - Invite [design partners](https://example.com)\n- [ ] Confirm `documents:read`\n\n> Keep review notes close.\n\n```ts\nconst ready = true;\n```",
        )
        .await;

        let before_blocks = get_blocks_for(&state, "mixed-list-noop").await;
        let before_projection = read_markdown_projection(&state, "mixed-list-noop")
            .await
            .unwrap();
        let room_id = room_id_for_document("mixed-list-noop");
        let room = get_or_create_room(&state, &room_id).await.unwrap();
        let mut rx = room.tx.subscribe();

        let result = apply_markdown_proposal(
            &state,
            "mixed-list-noop",
            ApplyMarkdownProposalRequest {
                proposal_id: "mixed-list-noop".to_string(),
                base_markdown_hash: before_projection.markdown_hash.clone(),
                next_markdown: before_projection.markdown.clone(),
                actor: None,
            },
        )
        .await
        .expect("canonical markdown reapply should succeed");

        let after_blocks = get_blocks_for(&state, "mixed-list-noop").await;
        assert_eq!(result.markdown, before_projection.markdown);
        assert_eq!(result.markdown_hash, before_projection.markdown_hash);
        assert_eq!(
            after_blocks
                .iter()
                .map(|block| &block.block_id)
                .collect::<Vec<_>>(),
            before_blocks
                .iter()
                .map(|block| &block.block_id)
                .collect::<Vec<_>>()
        );
        assert!(
            timeout(Duration::from_millis(50), rx.recv()).await.is_err(),
            "no-op markdown apply should not emit a sync broadcast"
        );

        let report = result.preservation_report.expect("report returned");
        assert_eq!(report.strategy, "noop_markdown_apply");
        assert_eq!(report.preserved_prefix_blocks, before_blocks.len());
        assert_eq!(report.preserved_suffix_blocks, 0);
        assert_eq!(report.removed_blocks, 0);
        assert_eq!(report.inserted_blocks, 0);
        assert!(!report.full_fragment_replaced);
    }

    #[tokio::test]
    async fn edit_by_stable_block_id_survives_insert_above_duplicate_blocks() {
        let state = test_state();
        seed(
            &state,
            "stable-id-target",
            "# Title\n\nDuplicate.\n\nDuplicate.",
        )
        .await;

        let before = get_blocks_for(&state, "stable-id-target").await;
        let target_id = before[2].block_id.clone();
        let target_fp = before[2].fingerprint.clone();

        let projection = read_markdown_projection(&state, "stable-id-target")
            .await
            .unwrap();
        apply_markdown_proposal(
            &state,
            "stable-id-target",
            ApplyMarkdownProposalRequest {
                proposal_id: "insert-above".to_string(),
                base_markdown_hash: projection.markdown_hash,
                next_markdown: "# Inserted\n\n# Title\n\nDuplicate.\n\nDuplicate.".to_string(),
                actor: None,
            },
        )
        .await
        .expect("insert above should preserve existing block ids");

        let after_insert = get_blocks_for(&state, "stable-id-target").await;
        assert_eq!(after_insert[3].block_id, target_id);
        assert_eq!(after_insert[2].markdown, "Duplicate.");
        assert_eq!(after_insert[3].markdown, "Duplicate.");

        let outcome = apply_block_edit_by_id_with_report(
            &state,
            "stable-id-target",
            &target_id,
            "Target edited.",
            Some(&target_fp),
        )
        .await
        .expect("stable block id edit should succeed after insert above");

        assert_eq!(outcome.preservation_report.block_id, target_id);
        assert_eq!(outcome.preservation_report.block_index, 3);
        assert_eq!(outcome.blocks[2].markdown, "Duplicate.");
        assert_eq!(outcome.blocks[3].markdown, "Target edited.");
        let changed: Vec<_> = outcome.audit_diff.iter().filter(|part| part.operation != "equal").collect();
        assert!(changed.iter().any(|part| part.operation == "delete" && part.value.contains("Duplicate.")));
        assert!(changed.iter().any(|part| part.operation == "insert" && part.value.contains("Target edited.")));
        assert!(!changed.iter().any(|part| part.value.contains("# Inserted")));
    }

    #[tokio::test]
    async fn fingerprints_are_deterministic_across_reads() {
        let state = test_state();
        seed(&state, "fp-stable", "# Title\n\nParagraph.").await;
        let b1 = get_blocks_for(&state, "fp-stable").await;
        let b2 = get_blocks_for(&state, "fp-stable").await;
        assert_eq!(b1[0].fingerprint, b2[0].fingerprint);
        assert_eq!(b1[1].fingerprint, b2[1].fingerprint);
    }

    // ── edit-block: normal cases ──────────────────────────────────────────────

    #[tokio::test]
    async fn edit_block_replaces_target_block_only() {
        let state = test_state();
        seed(&state, "edit-target", "# Title\n\nFirst.\n\nSecond.").await;

        let blocks = get_blocks_for(&state, "edit-target").await;
        let fp = blocks[1].fingerprint.clone();

        let result = apply_block_edit(&state, "edit-target", 1, "Updated.", Some(&fp))
            .await
            .expect("should succeed");

        assert_eq!(result.len(), 3);
        assert!(result[0].markdown.contains("Title"), "heading unchanged");
        assert!(result[1].markdown.contains("Updated"), "target replaced");
        assert!(result[2].markdown.contains("Second"), "tail unchanged");
    }

    #[tokio::test]
    async fn edit_block_text_only_same_block_carries_yjs_text_attributes() {
        let state = test_state();
        let attrs = Attrs::from([
            ("anchorId".into(), "anchor-1".into()),
            ("commentIds".into(), "[\"c1\",\"c2\"]".into()),
        ]);
        seed_single_paragraph_with_attrs(&state, "edit-carry-forward", "sample text 1", attrs)
            .await;

        let blocks = get_blocks_for(&state, "edit-carry-forward").await;
        let outcome = apply_block_edit_with_report(
            &state,
            "edit-carry-forward",
            0,
            "sample text22",
            Some(&blocks[0].fingerprint),
        )
        .await
        .expect("text-only edit should succeed");

        assert_eq!(outcome.blocks[0].markdown, "sample text22");
        assert_eq!(
            outcome.preservation_report.strategy,
            "text_only_same_block_carry_forward"
        );
        assert!(outcome.preservation_report.text_only_same_block);
        assert!(!outcome.preservation_report.replaced_top_level_block);
        assert_eq!(
            outcome.preservation_report.carried_forward_attribute_keys,
            vec!["anchorId".to_string(), "commentIds".to_string()]
        );

        let attr_keys = first_text_attr_keys(&state, "edit-carry-forward").await;
        assert_eq!(
            attr_keys,
            vec!["anchorId".to_string(), "commentIds".to_string()]
        );
    }

    #[tokio::test]
    async fn structural_direct_edit_on_metadata_block_is_rejected() {
        let state = test_state();
        let attrs = Attrs::from([
            ("anchorId".into(), "anchor-1".into()),
            ("commentIds".into(), "[\"c1\",\"c2\"]".into()),
        ]);
        seed_single_paragraph_with_attrs(&state, "metadata-blocked", "sample text 1", attrs).await;

        let blocks = get_blocks_for(&state, "metadata-blocked").await;
        let err = apply_block_edit_with_report(
            &state,
            "metadata-blocked",
            0,
            "# sample text 22",
            Some(&blocks[0].fingerprint),
        )
        .await
        .expect_err("structural change on metadata-bearing text must be blocked");

        match err {
            EditBlockError::MetadataAffectingChange {
                block_index,
                block_id,
                reason,
            } => {
                assert_eq!(block_index, 0);
                assert_eq!(block_id, blocks[0].block_id);
                assert_eq!(reason, "replacement_changes_block_type");
            }
            other => panic!("expected metadata-affecting error, got {other:?}"),
        }

        assert_eq!(
            first_text_attr_keys(&state, "metadata-blocked").await,
            vec!["anchorId".to_string(), "commentIds".to_string()]
        );
        let after = get_blocks_for(&state, "metadata-blocked").await;
        assert_eq!(after[0].markdown, "sample text 1");
    }

    #[tokio::test]
    async fn edit_block_structural_change_falls_back_to_block_replacement() {
        let state = test_state();
        seed(
            &state,
            "edit-structural-fallback",
            "# Title\n\nSingle paragraph.",
        )
        .await;
        let blocks = get_blocks_for(&state, "edit-structural-fallback").await;

        let outcome = apply_block_edit_with_report(
            &state,
            "edit-structural-fallback",
            1,
            "Part one.\n\nPart two.",
            Some(&blocks[1].fingerprint),
        )
        .await
        .expect("structural fallback should still succeed");

        assert_eq!(outcome.blocks.len(), 3);
        assert_eq!(outcome.preservation_report.strategy, "block_replace");
        assert!(outcome.preservation_report.replaced_top_level_block);
        assert_eq!(
            outcome.preservation_report.fallback_reason,
            Some("replacement_changes_block_count")
        );
    }

    #[tokio::test]
    async fn edit_block_without_fingerprint_is_rejected() {
        let state = test_state();
        seed(&state, "edit-nofp", "# Title\n\nOld.").await;

        let err = apply_block_edit(&state, "edit-nofp", 1, "New.", None)
            .await
            .expect_err("missing fingerprint should fail");
        assert!(matches!(err, EditBlockError::MissingFingerprint));
    }

    #[tokio::test]
    async fn edit_first_block() {
        let state = test_state();
        seed(&state, "edit-first", "# Old Title\n\nBody.").await;

        let blocks = get_blocks_for(&state, "edit-first").await;
        let result = apply_block_edit(
            &state,
            "edit-first",
            0,
            "# New Title",
            Some(&blocks[0].fingerprint),
        )
        .await
        .expect("should succeed");

        assert!(result[0].markdown.contains("New Title"));
        assert!(result[1].markdown.contains("Body")); // unchanged
    }

    #[tokio::test]
    async fn edit_last_block() {
        let state = test_state();
        seed(&state, "edit-last", "# Title\n\nA.\n\nB.").await;

        let blocks = get_blocks_for(&state, "edit-last").await;
        let last = blocks.last().unwrap();
        let result = apply_block_edit(
            &state,
            "edit-last",
            last.index,
            "Z.",
            Some(&last.fingerprint),
        )
        .await
        .expect("should succeed");

        assert!(result.last().unwrap().markdown.contains("Z"));
    }

    #[tokio::test]
    async fn edit_block_can_expand_one_to_many() {
        let state = test_state();
        seed(&state, "edit-expand", "# Title\n\nSingle paragraph.").await;
        let blocks = get_blocks_for(&state, "edit-expand").await;

        // Replace 1 paragraph with 2
        let result = apply_block_edit(
            &state,
            "edit-expand",
            1,
            "Part one.\n\nPart two.",
            Some(&blocks[1].fingerprint),
        )
        .await
        .expect("should succeed");

        assert_eq!(result.len(), 3); // heading + 2 new paragraphs
        assert!(result[1].markdown.contains("Part one"));
        assert!(result[2].markdown.contains("Part two"));
    }

    #[tokio::test]
    async fn edit_block_updated_fingerprints_reflect_new_content() {
        let state = test_state();
        seed(&state, "edit-fp-update", "# Title\n\nOld.").await;

        let before = get_blocks_for(&state, "edit-fp-update").await;
        apply_block_edit(
            &state,
            "edit-fp-update",
            1,
            "New.",
            Some(&before[1].fingerprint),
        )
        .await
        .unwrap();
        let after = get_blocks_for(&state, "edit-fp-update").await;

        assert_ne!(
            before[1].fingerprint, after[1].fingerprint,
            "fingerprint must change after edit"
        );
        assert_eq!(
            before[0].fingerprint, after[0].fingerprint,
            "unedited block fingerprint unchanged"
        );
    }

    // ── edit-block: error cases ───────────────────────────────────────────────

    #[tokio::test]
    async fn edit_block_rejects_out_of_bounds_index() {
        let state = test_state();
        seed(&state, "oob", "# Only one block.").await;

        let blocks = get_blocks_for(&state, "oob").await;
        let err = apply_block_edit(
            &state,
            "oob",
            99,
            "Irrelevant.",
            Some(&blocks[0].fingerprint),
        )
        .await
        .expect_err("should fail");

        match err {
            EditBlockError::NotFound {
                block_index,
                block_count,
            } => {
                assert_eq!(block_index, 99);
                assert_eq!(block_count, 1);
            }
            _ => panic!("expected NotFound"),
        }
    }

    #[tokio::test]
    async fn edit_block_rejects_stale_fingerprint() {
        let state = test_state();
        seed(&state, "stale", "# Title\n\nParagraph.").await;

        let err = apply_block_edit(&state, "stale", 0, "# New", Some("sha256:wrong"))
            .await
            .expect_err("should fail");

        match err {
            EditBlockError::Stale {
                block_index,
                expected,
                ..
            } => {
                assert_eq!(block_index, 0);
                assert_eq!(expected, "sha256:wrong");
            }
            _ => panic!("expected Stale"),
        }
    }

    #[tokio::test]
    async fn edit_block_rejects_empty_next_markdown() {
        let state = test_state();
        seed(&state, "empty-edit", "# Title").await;
        let blocks = get_blocks_for(&state, "empty-edit").await;

        // An empty string produces no PM nodes
        let err = apply_block_edit(&state, "empty-edit", 0, "   ", Some(&blocks[0].fingerprint))
            .await
            .expect_err("should fail");

        assert!(matches!(err, EditBlockError::EmptyContent));
    }

    #[tokio::test]
    async fn concurrent_edits_to_same_block_second_gets_conflict() {
        let state = test_state();
        seed(&state, "concurrent", "# Title\n\nShared block.").await;

        let blocks = get_blocks_for(&state, "concurrent").await;
        let fp = blocks[1].fingerprint.clone();

        // First edit succeeds
        apply_block_edit(&state, "concurrent", 1, "Agent A version.", Some(&fp))
            .await
            .expect("first edit should succeed");

        // Second edit with the stale fingerprint should fail
        let err = apply_block_edit(&state, "concurrent", 1, "Agent B version.", Some(&fp))
            .await
            .expect_err("second edit should fail");

        assert!(matches!(err, EditBlockError::Stale { .. }));
    }

    #[tokio::test]
    async fn concurrent_edits_to_different_blocks_both_succeed() {
        let state = test_state();
        seed(&state, "concurrent-diff", "# Title\n\nBlock A.\n\nBlock B.").await;

        let blocks = get_blocks_for(&state, "concurrent-diff").await;
        let fp_a = blocks[1].fingerprint.clone();
        let fp_b = blocks[2].fingerprint.clone();

        // Edit block 1 first — this rewrites the whole doc
        apply_block_edit(
            &state,
            "concurrent-diff",
            1,
            "Agent A edited Block A.",
            Some(&fp_a),
        )
        .await
        .expect("edit block 1 should succeed");

        // Now block 2's fingerprint hasn't changed (only block 1 was modified)
        let after = get_blocks_for(&state, "concurrent-diff").await;
        assert_eq!(
            after[2].fingerprint, fp_b,
            "block 2 fingerprint should be unchanged"
        );

        // Agent B's edit of block 2 should succeed with original fingerprint
        apply_block_edit(
            &state,
            "concurrent-diff",
            2,
            "Agent B edited Block B.",
            Some(&fp_b),
        )
        .await
        .expect("edit block 2 should succeed");

        let final_blocks = get_blocks_for(&state, "concurrent-diff").await;
        assert!(final_blocks[1].markdown.contains("Agent A"));
        assert!(final_blocks[2].markdown.contains("Agent B"));
    }

    #[tokio::test]
    async fn simultaneous_agent_edits_to_different_blocks_both_succeed() {
        let state = test_state();
        seed(
            &state,
            "simultaneous-diff",
            "# Title\n\nAgent A target.\n\nAgent B target.",
        )
        .await;

        let blocks = get_blocks_for(&state, "simultaneous-diff").await;
        let fp_a = blocks[1].fingerprint.clone();
        let fp_b = blocks[2].fingerprint.clone();

        let edit_a = apply_block_edit(
            &state,
            "simultaneous-diff",
            1,
            "Agent A landed.",
            Some(&fp_a),
        );
        let edit_b = apply_block_edit(
            &state,
            "simultaneous-diff",
            2,
            "Agent B landed.",
            Some(&fp_b),
        );

        let (result_a, result_b) = tokio::join!(edit_a, edit_b);
        result_a.expect("agent A edit should succeed");
        result_b.expect("agent B edit should succeed");

        let final_blocks = get_blocks_for(&state, "simultaneous-diff").await;
        assert!(final_blocks[1].markdown.contains("Agent A landed"));
        assert!(final_blocks[2].markdown.contains("Agent B landed"));
    }

    #[tokio::test]
    async fn server_side_markdown_apply_broadcast_converges_to_authoritative_projection() {
        let state = test_state();
        seed(&state, "broadcast-proposal", "# Title\n\nFirst.\n\nSecond.").await;

        let room = get_or_create_room(&state, &room_id_for_document("broadcast-proposal"))
            .await
            .unwrap();
        let mut rx = room.tx.subscribe();
        // Match the authenticated WebSocket handshake before replaying deltas.
        let mirror = Doc::new();
        let initial = room
            .read()
            .await
            .unwrap()
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        mirror
            .transact_mut()
            .apply_update(Update::decode_v1(&initial).unwrap());
        let before = read_markdown_projection(&state, "broadcast-proposal")
            .await
            .unwrap();
        let result = apply_markdown_proposal(
            &state,
            "broadcast-proposal",
            ApplyMarkdownProposalRequest {
                proposal_id: "broadcast-change".to_string(),
                base_markdown_hash: before.markdown_hash,
                next_markdown: "# Title\n\nFirst changed.\n\nSecond.".to_string(),
                actor: None,
            },
        )
        .await
        .expect("proposal apply should succeed");

        for _ in 0..4 {
            let message = timeout(Duration::from_secs(1), rx.recv())
                .await
                .expect("broadcast should arrive")
                .expect("broadcast channel should be open");
            let Some(update_bytes) = sync_update_payload(&message) else {
                continue;
            };
            let update = Update::decode_v1(update_bytes).expect("broadcast update decodes");
            mirror.transact_mut().apply_update(update);
            if markdown_from_doc(&mirror) == result.markdown {
                assert_eq!(
                    markdown_from_doc(&mirror),
                    "# Title\n\nFirst changed.\n\nSecond."
                );
                return;
            }
        }

        panic!(
            "broadcast replay did not converge; mirror markdown was {:?}",
            markdown_from_doc(&mirror)
        );
    }

    #[tokio::test]
    async fn server_side_block_edit_broadcast_converges_to_authoritative_projection() {
        let state = test_state();
        seed(&state, "broadcast-block", "# Title\n\nTarget.").await;
        let blocks = get_blocks_for(&state, "broadcast-block").await;
        let room = get_or_create_room(&state, &room_id_for_document("broadcast-block"))
            .await
            .unwrap();
        let mut rx = room.tx.subscribe();
        // Match the authenticated WebSocket handshake before replaying deltas.
        let mirror = Doc::new();
        let initial = room
            .read()
            .await
            .unwrap()
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        mirror
            .transact_mut()
            .apply_update(Update::decode_v1(&initial).unwrap());

        apply_block_edit_by_id_with_report(
            &state,
            "broadcast-block",
            &blocks[1].block_id,
            "Edited through block gateway.",
            Some(&blocks[1].fingerprint),
        )
        .await
        .expect("block edit should succeed");
        let expected = read_markdown_projection(&state, "broadcast-block")
            .await
            .unwrap();

        for _ in 0..4 {
            let message = timeout(Duration::from_secs(1), rx.recv())
                .await
                .expect("broadcast should arrive")
                .expect("broadcast channel should be open");
            let Some(update_bytes) = sync_update_payload(&message) else {
                continue;
            };
            let update = Update::decode_v1(update_bytes).expect("broadcast update decodes");
            mirror.transact_mut().apply_update(update);
            if markdown_from_doc(&mirror) == expected.markdown {
                assert_eq!(
                    markdown_from_doc(&mirror),
                    "# Title\n\nEdited through block gateway."
                );
                return;
            }
        }

        panic!(
            "block broadcast replay did not converge; mirror markdown was {:?}",
            markdown_from_doc(&mirror)
        );
    }

    #[tokio::test]
    async fn simultaneous_agent_edits_to_same_block_only_one_succeeds() {
        let state = test_state();
        seed(&state, "simultaneous-same", "# Title\n\nShared target.").await;

        let blocks = get_blocks_for(&state, "simultaneous-same").await;
        let fp = blocks[1].fingerprint.clone();

        let edit_a = apply_block_edit(
            &state,
            "simultaneous-same",
            1,
            "Agent A version.",
            Some(&fp),
        );
        let edit_b = apply_block_edit(
            &state,
            "simultaneous-same",
            1,
            "Agent B version.",
            Some(&fp),
        );

        let (result_a, result_b) = tokio::join!(edit_a, edit_b);
        let success_count = result_a.is_ok() as u8 + result_b.is_ok() as u8;
        let stale_count = matches!(result_a, Err(EditBlockError::Stale { .. })) as u8
            + matches!(result_b, Err(EditBlockError::Stale { .. })) as u8;

        assert_eq!(success_count, 1, "only one same-block edit can commit");
        assert_eq!(
            stale_count, 1,
            "second same-block edit gets a stale conflict"
        );

        let final_blocks = get_blocks_for(&state, "simultaneous-same").await;
        let final_markdown = &final_blocks[1].markdown;
        assert!(
            final_markdown.contains("Agent A version")
                || final_markdown.contains("Agent B version")
        );
        assert!(!final_markdown.contains("Shared target"));
    }

    // ── append ────────────────────────────────────────────────────────────────

    #[tokio::test]
    async fn append_adds_blocks_at_end() {
        let state = test_state();
        seed(&state, "append-end", "# Title\n\nExisting.").await;

        let result = apply_block_append(&state, "append-end", "## New Section\n\nNew content.")
            .await
            .expect("should succeed");

        assert_eq!(result.len(), 4); // heading + existing + heading + new content
        assert!(result[2].markdown.contains("New Section"));
        assert!(result[3].markdown.contains("New content"));

        let state = test_state();
        seed(&state, "append-audit", "# Title\n\nExisting.").await;
        let audit = apply_block_append_with_report(&state, "append-audit", "## New Section\n\nNew content.")
            .await.expect("append should provide audit detail");
        let changed: Vec<_> = audit.audit_diff.iter().filter(|part| part.operation != "equal").collect();
        assert!(changed.iter().all(|part| part.operation == "insert"));
        assert!(changed.iter().any(|part| part.value.contains("New Section")));
    }

    #[tokio::test]
    async fn append_to_empty_doc() {
        let state = test_state();
        let result = apply_block_append(&state, "append-empty", "# Hello")
            .await
            .expect("should succeed");

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].r#type, "heading");
    }

    #[tokio::test]
    async fn append_rejects_empty_markdown() {
        let state = test_state();
        let err = apply_block_append(&state, "append-empty-md", "   ")
            .await
            .expect_err("should fail");
        assert!(matches!(err, AppendError::EmptyContent));
    }

    #[tokio::test]
    async fn append_does_not_disturb_existing_block_fingerprints() {
        let state = test_state();
        seed(&state, "append-fp", "# Title\n\nExisting.").await;

        let before = get_blocks_for(&state, "append-fp").await;
        apply_block_append(&state, "append-fp", "New.")
            .await
            .unwrap();
        let after = get_blocks_for(&state, "append-fp").await;

        // First two blocks unchanged
        assert_eq!(before[0].fingerprint, after[0].fingerprint);
        assert_eq!(before[1].fingerprint, after[1].fingerprint);
    }
}
