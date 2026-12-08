use serde_json::{json, Map, Value};
use yrs::{
    types::{text::YChange, Attrs},
    Any, Out, ReadTxn, Text, TransactionMut, Xml, XmlElementPrelim, XmlElementRef, XmlFragment,
    XmlFragmentRef, XmlOut, XmlTextPrelim, XmlTextRef,
};

pub fn xml_fragment_to_prosemirror<T: ReadTxn>(fragment: &XmlFragmentRef, txn: &T) -> Value {
    json!({
        "type": "doc",
        "content": fragment
            .children(txn)
            .filter_map(|child| xml_out_to_node(child, txn))
            .collect::<Vec<_>>()
    })
}

pub fn replace_xml_fragment_from_prosemirror(
    fragment: &XmlFragmentRef,
    txn: &mut TransactionMut,
    doc: &Value,
) {
    if let Some(content) = doc.get("content").and_then(Value::as_array) {
        for child in content {
            push_node_to_fragment(fragment, txn, child);
        }
    }
}

/// Insert a single ProseMirror node at a specific index in the fragment.
/// Nodes after `index` are shifted right. Children of the inserted element
/// are still appended (relative to their parent), so no positional logic needed there.
pub fn insert_node_to_fragment_at(
    fragment: &XmlFragmentRef,
    txn: &mut TransactionMut,
    node: &Value,
    index: u32,
) {
    if let Some(text) = text_node_value(node) {
        fragment.insert(txn, index, XmlTextPrelim::new(text));
        return;
    }

    let node_type = match node.get("type").and_then(Value::as_str) {
        Some(t) if t != "text" => t,
        _ => return,
    };

    let element = fragment.insert(txn, index, XmlElementPrelim::empty(node_type));
    if let Some(attrs) = node.get("attrs").and_then(Value::as_object) {
        for (key, value) in attrs {
            element.insert_attribute(txn, key.as_str(), attr_to_string(value));
        }
    }
    push_node_children(&element, txn, node);
}

pub fn push_node_to_fragment(fragment: &XmlFragmentRef, txn: &mut TransactionMut, node: &Value) {
    if let Some(text) = text_node_value(node) {
        fragment.push_back(txn, XmlTextPrelim::new(text));
        return;
    }

    if let Some(element) = element_from_node(fragment, txn, node) {
        push_node_children(&element, txn, node);
    }
}

fn push_node_to_element(parent: &XmlElementRef, txn: &mut TransactionMut, node: &Value) {
    if let Some(text) = text_node_value(node) {
        let text_ref = parent.push_back(txn, XmlTextPrelim::new(""));
        let attrs = text_attrs(node);
        if attrs.is_empty() {
            text_ref.insert(txn, 0, text);
        } else {
            text_ref.insert_with_attributes(txn, 0, text, attrs);
        }
        return;
    }

    if let Some(element) = element_from_node(parent, txn, node) {
        push_node_children(&element, txn, node);
    }
}

fn push_node_children(element: &XmlElementRef, txn: &mut TransactionMut, node: &Value) {
    if let Some(content) = node.get("content").and_then(Value::as_array) {
        for child in content {
            push_node_to_element(element, txn, child);
        }
    }
}

fn element_from_node(
    parent: &impl XmlFragment,
    txn: &mut TransactionMut,
    node: &Value,
) -> Option<XmlElementRef> {
    let node_type = node.get("type")?.as_str()?;
    if node_type == "text" {
        return None;
    }

    let element = parent.push_back(txn, XmlElementPrelim::empty(node_type));
    if let Some(attrs) = node.get("attrs").and_then(Value::as_object) {
        for (key, value) in attrs {
            element.insert_attribute(txn, key.as_str(), attr_to_string(value));
        }
    }
    Some(element)
}

fn text_node_value(node: &Value) -> Option<&str> {
    if node.get("type").and_then(Value::as_str) == Some("text") {
        node.get("text").and_then(Value::as_str)
    } else {
        None
    }
}

fn attr_to_string(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        _ => value.to_string(),
    }
}

fn text_attrs(node: &Value) -> Attrs {
    let mut attrs = Attrs::new();
    if let Some(marks) = node.get("marks").and_then(Value::as_array) {
        for mark in marks {
            match mark.get("type").and_then(Value::as_str) {
                Some("bold") => attrs.insert("bold".into(), true.into()),
                Some("italic") => attrs.insert("italic".into(), true.into()),
                Some("code") => attrs.insert("code".into(), true.into()),
                Some("strike") => attrs.insert("strike".into(), true.into()),
                Some("link") => {
                    let href = mark
                        .get("attrs")
                        .and_then(|attrs| attrs.get("href"))
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    attrs.insert("link".into(), href.into())
                }
                _ => None,
            };
        }
    }
    attrs
}

fn xml_out_to_node<T: ReadTxn>(node: XmlOut, txn: &T) -> Option<Value> {
    match node {
        XmlOut::Element(element) => {
            let node_type = element.tag().to_string();
            let attrs = element_attrs(&element, txn);
            let content = element
                .children(txn)
                .filter_map(|child| xml_out_to_node(child, txn))
                .collect::<Vec<_>>();

            let mut out = Map::new();
            out.insert("type".to_string(), Value::String(node_type));
            if !attrs.is_empty() {
                out.insert("attrs".to_string(), Value::Object(attrs));
            }
            if !content.is_empty() {
                out.insert("content".to_string(), Value::Array(content));
            }
            Some(Value::Object(out))
        }
        XmlOut::Text(text) => {
            let content = xml_text_to_nodes(&text, txn);
            match content.len() {
                0 => None,
                1 => content.into_iter().next(),
                _ => Some(json!({ "type": "paragraph", "content": content })),
            }
        }
        XmlOut::Fragment(fragment) => Some(xml_fragment_to_prosemirror(&fragment, txn)),
    }
}

fn xml_text_to_nodes<T: ReadTxn>(text: &XmlTextRef, txn: &T) -> Vec<Value> {
    text.diff(txn, YChange::identity)
        .into_iter()
        .filter_map(|diff| {
            let text = match diff.insert {
                Out::Any(Any::String(value)) => value.to_string(),
                Out::Any(value) => value.to_string(),
                _ => return None,
            };

            if text.is_empty() {
                return None;
            }

            let mut node = Map::new();
            node.insert("type".to_string(), Value::String("text".to_string()));
            node.insert("text".to_string(), Value::String(text));

            let marks = diff
                .attributes
                .as_deref()
                .map(text_marks)
                .unwrap_or_default();
            if !marks.is_empty() {
                node.insert("marks".to_string(), Value::Array(marks));
            }

            Some(Value::Object(node))
        })
        .collect()
}

fn element_attrs<T: ReadTxn>(element: &impl Xml, txn: &T) -> Map<String, Value> {
    element
        .attributes(txn)
        .map(|(key, value)| (key.to_string(), parse_attr_value(&value)))
        .collect()
}

fn parse_attr_value(value: &str) -> Value {
    match value {
        "true" => Value::Bool(true),
        "false" => Value::Bool(false),
        _ => value
            .parse::<u64>()
            .map(|n| Value::Number(n.into()))
            .unwrap_or_else(|_| Value::String(value.to_string())),
    }
}

fn text_marks(attrs: &yrs::types::Attrs) -> Vec<Value> {
    let mut marks = Vec::new();
    for (key, value) in attrs {
        if matches!(value, Any::Null | Any::Bool(false)) {
            continue;
        }

        let mark = match key.as_ref() {
            "bold" | "strong" | "b" => Some(json!({ "type": "bold" })),
            "italic" | "em" | "i" => Some(json!({ "type": "italic" })),
            "code" => Some(json!({ "type": "code" })),
            "strike" | "s" => Some(json!({ "type": "strike" })),
            "link" => Some(link_mark(value)),
            _ => None,
        };

        if let Some(mark) = mark {
            marks.push(mark);
        }
    }

    marks
}

fn link_mark(value: &Any) -> Value {
    match value {
        Any::Map(map) => {
            let href = map
                .get("href")
                .map(|href| href.to_string())
                .unwrap_or_default();
            json!({ "type": "link", "attrs": { "href": href } })
        }
        Any::String(href) => json!({ "type": "link", "attrs": { "href": href.to_string() } }),
        _ => json!({ "type": "link", "attrs": { "href": value.to_string() } }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{types::Attrs, Doc, Text, Transact, XmlElementPrelim, XmlFragment, XmlTextPrelim};

    #[test]
    fn converts_yjs_xml_to_prosemirror_shape() {
        let doc = Doc::new();
        let root = doc.get_or_insert_xml_fragment("default");
        let mut txn = doc.transact_mut();

        let heading = root.push_back(&mut txn, XmlElementPrelim::empty("heading"));
        heading.insert_attribute(&mut txn, "level", "1");
        heading.push_back(&mut txn, XmlTextPrelim::new("Launch Plan"));

        let list = root.push_back(&mut txn, XmlElementPrelim::empty("bulletList"));
        let item = list.push_back(&mut txn, XmlElementPrelim::empty("listItem"));
        let paragraph = item.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new("Define beta users"));

        let rich = xml_fragment_to_prosemirror(&root, &txn);

        assert_eq!(
            rich,
            json!({
                "type": "doc",
                "content": [
                    { "type": "heading", "attrs": { "level": 1 }, "content": [{ "type": "text", "text": "Launch Plan" }] },
                    {
                        "type": "bulletList",
                        "content": [{
                            "type": "listItem",
                            "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Define beta users" }] }]
                        }]
                    }
                ]
            })
        );
    }

    #[test]
    fn preserves_text_marks() {
        let doc = Doc::new();
        let root = doc.get_or_insert_xml_fragment("default");
        let mut txn = doc.transact_mut();
        let paragraph = root.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new(""));

        let bold = Attrs::from([("bold".into(), true.into())]);
        text.insert_with_attributes(&mut txn, 0, "Important", bold);

        let rich = xml_fragment_to_prosemirror(&root, &txn);
        assert_eq!(
            rich["content"][0]["content"][0],
            json!({ "type": "text", "text": "Important", "marks": [{ "type": "bold" }] })
        );
    }
}
