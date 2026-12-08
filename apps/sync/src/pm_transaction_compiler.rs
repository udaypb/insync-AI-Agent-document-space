use serde::Serialize;
use serde_json::Value;
use yrs::{TransactionMut, XmlFragment, XmlFragmentRef};

use crate::yjs_projection;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreservationReport {
    pub strategy: &'static str,
    pub current_block_count: usize,
    pub next_block_count: usize,
    pub preserved_prefix_blocks: usize,
    pub preserved_suffix_blocks: usize,
    pub removed_blocks: usize,
    pub inserted_blocks: usize,
    pub full_fragment_replaced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataAffectingChange {
    pub reason: &'static str,
    pub changed_block_start: usize,
    pub changed_block_count: usize,
}

fn content(doc: &Value) -> Vec<Value> {
    doc.get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn common_prefix_len(current: &[Value], next: &[Value]) -> usize {
    current
        .iter()
        .zip(next.iter())
        .take_while(|(left, right)| nodes_equal_for_merge(left, right))
        .count()
}

fn common_suffix_len(current: &[Value], next: &[Value], prefix_len: usize) -> usize {
    let max_suffix = current.len().min(next.len()).saturating_sub(prefix_len);
    (0..max_suffix)
        .take_while(|offset| {
            nodes_equal_for_merge(
                &current[current.len() - 1 - offset],
                &next[next.len() - 1 - offset],
            )
        })
        .count()
}

fn nodes_equal_for_merge(left: &Value, right: &Value) -> bool {
    comparable_node(left) == comparable_node(right)
}

fn comparable_node(node: &Value) -> Value {
    let mut node = node.clone();
    remove_internal_attrs(&mut node);
    node
}

fn remove_internal_attrs(node: &mut Value) {
    if let Some(attrs) = node.get_mut("attrs").and_then(Value::as_object_mut) {
        attrs.remove("blockId");
        if attrs.is_empty() {
            node.as_object_mut().map(|object| object.remove("attrs"));
        }
    }

    if let Some(content) = node.get_mut("content").and_then(Value::as_array_mut) {
        for child in content {
            remove_internal_attrs(child);
        }
    }
}

pub fn apply_top_level_merge(
    fragment: &XmlFragmentRef,
    txn: &mut TransactionMut,
    current_doc: &Value,
    next_doc: &Value,
) -> PreservationReport {
    try_apply_top_level_merge(fragment, txn, current_doc, next_doc)
        .expect("metadata-affecting top-level merge must use try_apply_top_level_merge")
}

pub fn try_apply_top_level_merge(
    fragment: &XmlFragmentRef,
    txn: &mut TransactionMut,
    current_doc: &Value,
    next_doc: &Value,
) -> Result<PreservationReport, MetadataAffectingChange> {
    let current_nodes = content(current_doc);
    let next_nodes = content(next_doc);
    let prefix_len = common_prefix_len(&current_nodes, &next_nodes);
    let suffix_len = common_suffix_len(&current_nodes, &next_nodes, prefix_len);

    let remove_start = prefix_len;
    let remove_count = current_nodes.len().saturating_sub(prefix_len + suffix_len);
    let insert_start = prefix_len;
    let insert_end = next_nodes.len().saturating_sub(suffix_len);
    let insert_nodes = if insert_start <= insert_end {
        &next_nodes[insert_start..insert_end]
    } else {
        &[]
    };

    if remove_count > 0
        && current_nodes[remove_start..remove_start + remove_count]
            .iter()
            .any(node_has_non_markdown_metadata)
    {
        return Err(MetadataAffectingChange {
            reason: "changed_span_contains_non_markdown_metadata",
            changed_block_start: remove_start,
            changed_block_count: remove_count,
        });
    }

    if remove_count > 0 {
        fragment.remove_range(txn, remove_start as u32, remove_count as u32);
    }

    for (offset, node) in insert_nodes.iter().enumerate() {
        yjs_projection::insert_node_to_fragment_at(
            fragment,
            txn,
            node,
            (remove_start + offset) as u32,
        );
    }

    Ok(PreservationReport {
        strategy: "top_level_structural_merge",
        current_block_count: current_nodes.len(),
        next_block_count: next_nodes.len(),
        preserved_prefix_blocks: prefix_len,
        preserved_suffix_blocks: suffix_len,
        removed_blocks: remove_count,
        inserted_blocks: insert_nodes.len(),
        full_fragment_replaced: remove_count == current_nodes.len()
            && insert_nodes.len() == next_nodes.len()
            && current_nodes.len() > 0,
    })
}

pub fn node_has_non_markdown_metadata(node: &Value) -> bool {
    let node_type = node.get("type").and_then(Value::as_str).unwrap_or("");
    if matches!(
        node_type,
        "table" | "tableRow" | "tableCell" | "tableHeader" | "inlineDatabase" | "anchor"
    ) {
        return true;
    }

    if let Some(attrs) = node.get("attrs").and_then(Value::as_object) {
        for key in attrs.keys() {
            let allowed = key == "blockId"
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
            let known_mark = matches!(
                mark_type,
                "bold" | "strong" | "b" | "italic" | "em" | "i" | "code" | "strike" | "s" | "link"
            );
            if !known_mark {
                return true;
            }
            if mark_type != "link"
                && mark
                    .get("attrs")
                    .and_then(Value::as_object)
                    .is_some_and(|attrs| !attrs.is_empty())
            {
                return true;
            }
            if mark_type == "link"
                && mark
                    .get("attrs")
                    .and_then(Value::as_object)
                    .is_some_and(|attrs| {
                        attrs.keys().any(|key| {
                            !matches!(key.as_str(), "href" | "title" | "target" | "rel" | "class")
                        })
                    })
            {
                return true;
            }
        }
    }

    node.get("content")
        .and_then(Value::as_array)
        .is_some_and(|children| children.iter().any(node_has_non_markdown_metadata))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use yrs::{Doc, Transact};

    fn doc_with(nodes: Vec<Value>) -> Value {
        json!({ "type": "doc", "content": nodes })
    }

    #[test]
    fn reports_unchanged_prefix_and_suffix() {
        let current = doc_with(vec![
            json!({ "type": "heading", "attrs": { "level": 1 }, "content": [{ "type": "text", "text": "Title" }] }),
            json!({ "type": "paragraph", "content": [{ "type": "text", "text": "Old" }] }),
            json!({ "type": "paragraph", "content": [{ "type": "text", "text": "Tail" }] }),
        ]);
        let next = doc_with(vec![
            json!({ "type": "heading", "attrs": { "level": 1 }, "content": [{ "type": "text", "text": "Title" }] }),
            json!({ "type": "paragraph", "content": [{ "type": "text", "text": "New" }] }),
            json!({ "type": "paragraph", "content": [{ "type": "text", "text": "Tail" }] }),
        ]);

        let doc = Doc::new();
        let fragment = doc.get_or_insert_xml_fragment("default");
        let mut txn = doc.transact_mut();
        crate::yjs_projection::replace_xml_fragment_from_prosemirror(&fragment, &mut txn, &current);

        let report = apply_top_level_merge(&fragment, &mut txn, &current, &next);

        assert_eq!(report.preserved_prefix_blocks, 1);
        assert_eq!(report.preserved_suffix_blocks, 1);
        assert_eq!(report.removed_blocks, 1);
        assert_eq!(report.inserted_blocks, 1);
        assert!(!report.full_fragment_replaced);
    }

    #[test]
    fn merge_equality_ignores_internal_block_ids() {
        let current = doc_with(vec![
            json!({ "type": "heading", "attrs": { "level": 1, "blockId": "b1" }, "content": [{ "type": "text", "text": "Title" }] }),
            json!({ "type": "paragraph", "attrs": { "blockId": "b2" }, "content": [{ "type": "text", "text": "Tail" }] }),
        ]);
        let next = doc_with(vec![
            json!({ "type": "heading", "attrs": { "level": 1 }, "content": [{ "type": "text", "text": "Title" }] }),
            json!({ "type": "paragraph", "content": [{ "type": "text", "text": "Tail" }] }),
        ]);

        let doc = Doc::new();
        let fragment = doc.get_or_insert_xml_fragment("default");
        let mut txn = doc.transact_mut();
        crate::yjs_projection::replace_xml_fragment_from_prosemirror(&fragment, &mut txn, &current);

        let report = apply_top_level_merge(&fragment, &mut txn, &current, &next);

        assert_eq!(report.preserved_prefix_blocks, 2);
        assert_eq!(report.removed_blocks, 0);
        assert_eq!(report.inserted_blocks, 0);
    }
}
