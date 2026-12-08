use wasm_bindgen::prelude::*;
use insync_markdown_core::{markdown_to_prosemirror, prosemirror_to_markdown};

use serde::Serialize;

#[wasm_bindgen(js_name = markdownToRichText)]
pub fn markdown_to_rich_text(markdown: &str) -> Result<JsValue, JsValue> {
    let json_value = markdown_to_prosemirror(markdown);
    let serializer = serde_wasm_bindgen::Serializer::new().serialize_maps_as_objects(true);
    json_value.serialize(&serializer).map_err(|e| JsValue::from(e.to_string()))
}

#[wasm_bindgen(js_name = richTextToMarkdown)]
pub fn rich_text_to_markdown(json: JsValue) -> Result<String, JsValue> {
    let json_value: serde_json::Value = serde_wasm_bindgen::from_value(json).map_err(|e| JsValue::from(e.to_string()))?;
    Ok(prosemirror_to_markdown(&json_value))
}
