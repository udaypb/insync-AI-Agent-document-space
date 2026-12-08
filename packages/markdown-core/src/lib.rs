use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag};
use serde_json::{json, Map, Value};

/// Convert Markdown string to ProseMirror JSON AST.
///
pub fn markdown_to_prosemirror(markdown: &str) -> Value {
    let parser = Parser::new_ext(
        markdown,
        Options::ENABLE_TASKLISTS | Options::ENABLE_STRIKETHROUGH,
    );
    let mut builder = MarkdownAstBuilder::default();

    for event in parser {
        builder.handle_event(event);
    }

    builder.finish()
}

#[derive(Default)]
struct MarkdownAstBuilder {
    stack: Vec<Value>,
    marks: Vec<Value>,
    root_content: Vec<Value>,
}

impl MarkdownAstBuilder {
    fn handle_event(&mut self, event: Event<'_>) {
        match event {
            Event::Start(tag) => self.start_tag(tag),
            Event::End(tag) => self.end_tag(tag),
            Event::Text(text) => self.push_text(text.as_ref(), false),
            Event::Code(code) => self.push_text(code.as_ref(), true),
            Event::SoftBreak => self.push_text("\n", false),
            Event::HardBreak => self.push_node(json!({ "type": "hardBreak" })),
            Event::Rule => self.push_node(json!({ "type": "horizontalRule" })),
            Event::TaskListMarker(checked) => self.apply_task_marker(checked),
            Event::Html(html) | Event::FootnoteReference(html) => self.push_text(html.as_ref(), false),
        }
    }

    fn start_tag(&mut self, tag: Tag<'_>) {
        match tag {
            Tag::Paragraph => self.stack.push(json!({ "type": "paragraph", "content": [] })),
            Tag::Heading(level, _, _) => self.stack.push(json!({
                "type": "heading",
                "attrs": { "level": heading_level(level) },
                "content": []
            })),
            Tag::BlockQuote => self.stack.push(json!({ "type": "blockquote", "content": [] })),
            Tag::CodeBlock(kind) => {
                let language = match kind {
                    CodeBlockKind::Fenced(info) => info.split_whitespace().next().unwrap_or("").to_string(),
                    CodeBlockKind::Indented => String::new(),
                };
                self.stack.push(json!({
                    "type": "codeBlock",
                    "attrs": { "language": language },
                    "content": []
                }));
            }
            Tag::List(Some(start)) => self.stack.push(json!({
                "type": "orderedList",
                "attrs": { "start": start },
                "content": []
            })),
            Tag::List(None) => self.stack.push(json!({ "type": "bulletList", "content": [] })),
            Tag::Item => self.stack.push(json!({ "type": "listItem", "content": [] })),
            Tag::Emphasis => self.marks.push(json!({ "type": "italic" })),
            Tag::Strong => self.marks.push(json!({ "type": "bold" })),
            Tag::Strikethrough => self.marks.push(json!({ "type": "strike" })),
            Tag::Link(_, href, _) => self.marks.push(json!({ "type": "link", "attrs": { "href": href.to_string() } })),
            Tag::Image(_, href, title) => {
                self.stack.push(json!({
                    "type": "image",
                    "attrs": { "src": href.to_string(), "title": title.to_string() }
                }));
            }
            Tag::FootnoteDefinition(label) => self.stack.push(json!({
                "type": "footnoteDefinition",
                "attrs": { "label": label.to_string() },
                "content": []
            })),
            Tag::Table(_) => self.stack.push(json!({ "type": "table", "content": [] })),
            Tag::TableHead => self.stack.push(json!({ "type": "tableHead", "content": [] })),
            Tag::TableRow => self.stack.push(json!({ "type": "tableRow", "content": [] })),
            Tag::TableCell => self.stack.push(json!({ "type": "tableCell", "content": [] })),
        }
    }

    fn end_tag(&mut self, tag: Tag<'_>) {
        match tag {
            Tag::Emphasis | Tag::Strong | Tag::Strikethrough | Tag::Link(_, _, _) => {
                self.marks.pop();
            }
            Tag::Item => {
                if let Some(node) = self.stack.pop() {
                    self.push_node(normalize_list_item(node));
                }
            }
            _ => {
                if let Some(node) = self.stack.pop() {
                    self.push_node(node);
                }
            }
        }
    }

    fn push_text(&mut self, text: &str, code: bool) {
        if text.is_empty() {
            return;
        }

        let mut node = Map::new();
        node.insert("type".to_string(), Value::String("text".to_string()));
        node.insert("text".to_string(), Value::String(text.to_string()));

        let mut marks = self.marks.clone();
        if code {
            marks.push(json!({ "type": "code" }));
        }
        if !marks.is_empty() {
            node.insert("marks".to_string(), Value::Array(marks));
        }

        self.push_node(Value::Object(node));
    }

    fn push_node(&mut self, node: Value) {
        if let Some(parent) = self.stack.last_mut() {
            ensure_content(parent).push(node);
        } else {
            self.root_content.push(node);
        }
    }

    fn apply_task_marker(&mut self, checked: bool) {
        if let Some(item) = self.stack.last_mut() {
            set_node_type(item, "taskItem");
            ensure_attrs(item).insert("checked".to_string(), Value::Bool(checked));
        }

        if self.stack.len() >= 2 {
            let parent_index = self.stack.len() - 2;
            if node_type(&self.stack[parent_index]) == "bulletList" {
                set_node_type(&mut self.stack[parent_index], "taskList");
            }
        }
    }

    fn finish(mut self) -> Value {
        while let Some(node) = self.stack.pop() {
            self.push_node(node);
        }

        if self.root_content.is_empty() {
            self.root_content.push(json!({ "type": "paragraph" }));
        }

        json!({
            "type": "doc",
            "content": self.root_content
        })
    }
}

fn heading_level(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

fn ensure_content(node: &mut Value) -> &mut Vec<Value> {
    let object = node.as_object_mut().expect("ProseMirror node must be object");
    object
        .entry("content")
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
        .expect("content must be an array")
}

fn ensure_attrs(node: &mut Value) -> &mut Map<String, Value> {
    let object = node.as_object_mut().expect("ProseMirror node must be object");
    object
        .entry("attrs")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .expect("attrs must be an object")
}

fn set_node_type(node: &mut Value, node_type: &str) {
    node.as_object_mut()
        .expect("ProseMirror node must be object")
        .insert("type".to_string(), Value::String(node_type.to_string()));
}

fn normalize_list_item(mut node: Value) -> Value {
    let Some(children) = node.get_mut("content").and_then(|value| value.as_array_mut()) else {
        return node;
    };

    let mut normalized = Vec::new();
    let mut inline_buffer = Vec::new();

    for child in std::mem::take(children) {
        if is_inline_list_child(&child) {
            inline_buffer.push(child);
        } else {
            flush_inline_buffer(&mut normalized, &mut inline_buffer);
            normalized.push(child);
        }
    }
    flush_inline_buffer(&mut normalized, &mut inline_buffer);

    *children = normalized;
    node
}

fn is_inline_list_child(node: &Value) -> bool {
    matches!(node_type(node), "text" | "hardBreak" | "image")
}

fn flush_inline_buffer(normalized: &mut Vec<Value>, inline_buffer: &mut Vec<Value>) {
    if inline_buffer.is_empty() {
        return;
    }

    normalized.push(json!({
        "type": "paragraph",
        "content": std::mem::take(inline_buffer)
    }));
}

/// Convert a ProseMirror/Tiptap-style JSON AST to Markdown.
pub fn prosemirror_to_markdown(doc: &Value) -> String {
    let mut out = MarkdownWriter::default();
    out.write_blocks(content(doc), 0);
    out.finish()
}

#[derive(Default)]
struct MarkdownWriter {
    lines: Vec<String>,
}

impl MarkdownWriter {
    fn write_blocks(&mut self, nodes: &[Value], depth: usize) {
        for node in nodes {
            self.write_block(node, depth);
        }
    }

    fn write_block(&mut self, node: &Value, depth: usize) {
        match node_type(node) {
            "doc" => self.write_blocks(content(node), depth),
            "paragraph" => self.push_paragraph(inline_content(node)),
            "heading" => {
                let level = attr_u64(node, "level").unwrap_or(1).clamp(1, 6);
                self.push_line(format!("{} {}", "#".repeat(level as usize), inline_content(node)));
                self.push_blank();
            }
            "bulletList" => self.write_list(node, depth, ListKind::Bullet),
            "orderedList" => self.write_list(node, depth, ListKind::Ordered),
            "taskList" => self.write_list(node, depth, ListKind::Task),
            "listItem" => self.write_list_item(node, depth, ListKind::Bullet, 1),
            "taskItem" => self.write_list_item(node, depth, ListKind::Task, 1),
            "blockquote" => self.write_blockquote(node, depth),
            "codeBlock" => self.write_code_block(node),
            "horizontalRule" => {
                self.push_line("---".to_string());
                self.push_blank();
            }
            "hardBreak" => self.push_line(String::new()),
            "image" => {
                let src = node.get("attrs")
                    .and_then(|a| a.get("src"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let alt = node.get("attrs")
                    .and_then(|a| a.get("alt"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("image");
                self.push_line(format!("![{}]({})", alt, src));
                self.push_blank();
            }
            "table" => {
                self.write_table(node);
                self.push_blank();
            }
            _ => {
                let text = inline_content(node);
                if !text.trim().is_empty() {
                    self.push_paragraph(text);
                } else {
                    self.write_blocks(content(node), depth);
                }
            }
        }
    }

    fn write_list(&mut self, node: &Value, depth: usize, kind: ListKind) {
        let start = attr_u64(node, "start").unwrap_or(1) as usize;
        for (index, item) in content(node).iter().enumerate() {
            let item_kind = match node_type(item) {
                "taskItem" => ListKind::Task,
                "listItem" if kind == ListKind::Ordered => ListKind::Ordered,
                _ => kind,
            };
            self.write_list_item(item, depth, item_kind, start + index);
        }
        self.push_blank();
    }

    fn write_list_item(&mut self, node: &Value, depth: usize, kind: ListKind, ordinal: usize) {
        let indent = "   ".repeat(depth);
        let marker = match kind {
            ListKind::Bullet => "-".to_string(),
            ListKind::Ordered => format!("{}.", ordinal),
            ListKind::Task => {
                if attr_bool(node, "checked").unwrap_or(false) {
                    "- [x]".to_string()
                } else {
                    "- [ ]".to_string()
                }
            }
        };

        let mut first = true;
        for child in content(node) {
            match node_type(child) {
                "paragraph" => {
                    let text = inline_content(child);
                    if first {
                        self.push_line(format!("{}{} {}", indent, marker, text));
                        first = false;
                    } else if !text.trim().is_empty() {
                        self.push_line(format!("{}  {}", indent, text));
                    }
                }
                "bulletList" => {
                    first = false;
                    self.write_list(child, depth + 1, ListKind::Bullet);
                }
                "orderedList" => {
                    first = false;
                    self.write_list(child, depth + 1, ListKind::Ordered);
                }
                "taskList" => {
                    first = false;
                    self.write_list(child, depth + 1, ListKind::Task);
                }
                _ => {
                    let text = inline_content(child);
                    if !text.trim().is_empty() {
                        self.push_line(format!("{}  {}", indent, text));
                    }
                }
            }
        }
    }

    fn write_table(&mut self, node: &Value) {
        // Flatten all rows from thead/tbody/tr children
        let mut rows: Vec<Vec<String>> = Vec::new();
        for child in content(node) {
            match node_type(child) {
                "tableRow" => {
                    let cells: Vec<String> = content(child)
                        .iter()
                        .map(|cell| inline_content(cell))
                        .collect();
                    rows.push(cells);
                }
                "tableHeader" | "tableHead" | "tableBody" | "tableFooter" => {
                    for row in content(child) {
                        if node_type(row) == "tableRow" {
                            let cells: Vec<String> = content(row)
                                .iter()
                                .map(|cell| inline_content(cell))
                                .collect();
                            rows.push(cells);
                        }
                    }
                }
                _ => {}
            }
        }
        if rows.is_empty() {
            return;
        }
        // Header row
        let header = &rows[0];
        self.push_line(format!("| {} |", header.join(" | ")));
        self.push_line(format!("|{}|", header.iter().map(|_| "---|").collect::<String>()));
        // Data rows
        for row in rows.iter().skip(1) {
            self.push_line(format!("| {} |", row.join(" | ")));
        }
    }

    fn write_blockquote(&mut self, node: &Value, depth: usize) {
        let mut nested = MarkdownWriter::default();
        nested.write_blocks(content(node), depth);
        let rendered = nested.finish();
        for line in rendered.lines() {
            if line.is_empty() {
                self.push_line(">".to_string());
            } else {
                self.push_line(format!("> {}", line));
            }
        }
        self.push_blank();
    }

    fn write_code_block(&mut self, node: &Value) {
        let language = attr_str(node, "language")
            .or_else(|| attr_str(node, "lang"))
            .unwrap_or("");
        self.push_line(format!("```{}", language));
        self.push_line(plain_text(node).trim_end_matches('\n').to_string());
        self.push_line("```".to_string());
        self.push_blank();
    }

    fn push_paragraph(&mut self, text: String) {
        if !text.trim().is_empty() {
            self.push_line(text);
            self.push_blank();
        }
    }

    fn push_line(&mut self, line: String) {
        self.lines.push(line);
    }

    fn push_blank(&mut self) {
        if self.lines.last().is_some_and(|line| !line.is_empty()) {
            self.lines.push(String::new());
        }
    }

    fn finish(mut self) -> String {
        while self.lines.last().is_some_and(|line| line.is_empty()) {
            self.lines.pop();
        }
        self.lines.join("\n")
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ListKind {
    Bullet,
    Ordered,
    Task,
}

fn inline_content(node: &Value) -> String {
    content(node)
        .iter()
        .map(inline_node)
        .collect::<Vec<_>>()
        .join("")
}

fn inline_node(node: &Value) -> String {
    match node_type(node) {
        "text" => apply_marks(escape_inline(node.get("text").and_then(|v| v.as_str()).unwrap_or("")), node),
        "hardBreak" => "  \n".to_string(),
        "codeBlock" => plain_text(node),
        _ => inline_content(node),
    }
}

fn apply_marks(mut text: String, node: &Value) -> String {
    let Some(marks) = node.get("marks").and_then(|v| v.as_array()) else {
        return text;
    };

    if marks.iter().any(|mark| node_type(mark) == "code") {
        text = format!("`{}`", text.replace('`', "\\`"));
    }
    if marks.iter().any(|mark| matches!(node_type(mark), "bold" | "strong")) {
        text = format!("**{}**", text);
    }
    if marks.iter().any(|mark| matches!(node_type(mark), "italic" | "em")) {
        text = format!("_{}_", text);
    }
    if marks.iter().any(|mark| node_type(mark) == "strike") {
        text = format!("~~{}~~", text);
    }
    if let Some(link) = marks.iter().find(|mark| node_type(mark) == "link") {
        if let Some(href) = attr_str(link, "href") {
            text = format!("[{}]({})", text, href);
        }
    }

    text
}

fn plain_text(node: &Value) -> String {
    if let Some(text) = node.get("text").and_then(|v| v.as_str()) {
        return text.to_string();
    }
    content(node)
        .iter()
        .map(plain_text)
        .collect::<Vec<_>>()
        .join("")
}

fn escape_inline(text: &str) -> String {
    text.replace('\\', "\\\\")
}

fn content(node: &Value) -> &[Value] {
    node.get("content")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn node_type(node: &Value) -> &str {
    node.get("type").and_then(|v| v.as_str()).unwrap_or("")
}

fn attr<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
    node.get("attrs").and_then(|v| v.get(key))
}

fn attr_str<'a>(node: &'a Value, key: &str) -> Option<&'a str> {
    attr(node, key).and_then(|v| v.as_str())
}

fn attr_u64(node: &Value, key: &str) -> Option<u64> {
    attr(node, key).and_then(|v| {
        v.as_u64()
            .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
    })
}

fn attr_bool(node: &Value, key: &str) -> Option<bool> {
    attr(node, key).and_then(|v| {
        v.as_bool().or_else(|| match v.as_str()? {
            "true" => Some(true),
            "false" => Some(false),
            _ => None,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_heading_paragraph_and_bullet_list() {
        let doc = json!({
            "type": "doc",
            "content": [
                { "type": "heading", "attrs": { "level": 1 }, "content": [{ "type": "text", "text": "Launch Plan" }] },
                { "type": "paragraph", "content": [{ "type": "text", "text": "Intro" }] },
                {
                    "type": "bulletList",
                    "content": [
                        { "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Define beta users" }] }] },
                        { "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Connect MCP agent" }] }] }
                    ]
                }
            ]
        });

        assert_eq!(
            prosemirror_to_markdown(&doc),
            "# Launch Plan\n\nIntro\n\n- Define beta users\n- Connect MCP agent"
        );
    }

    #[test]
    fn serializes_nested_ordered_and_task_lists() {
        let doc = json!({
            "type": "doc",
            "content": [{
                "type": "orderedList",
                "attrs": { "start": 2 },
                "content": [{
                    "type": "listItem",
                    "content": [
                        { "type": "paragraph", "content": [{ "type": "text", "text": "Review" }] },
                        {
                            "type": "taskList",
                            "content": [
                                { "type": "taskItem", "attrs": { "checked": false }, "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Scopes" }] }] },
                                { "type": "taskItem", "attrs": { "checked": true }, "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Audit" }] }] }
                            ]
                        }
                    ]
                }]
            }]
        });

        assert_eq!(
            prosemirror_to_markdown(&doc),
            "2. Review\n   - [ ] Scopes\n   - [x] Audit"
        );
    }

    #[test]
    fn serializes_marks_links_blockquotes_and_code() {
        let doc = json!({
            "type": "doc",
            "content": [
                {
                    "type": "paragraph",
                    "content": [
                        { "type": "text", "text": "Use ", "marks": [] },
                        { "type": "text", "text": "scoped", "marks": [{ "type": "bold" }] },
                        { "type": "text", "text": " ", "marks": [] },
                        { "type": "text", "text": "tokens", "marks": [{ "type": "italic" }, { "type": "link", "attrs": { "href": "https://example.com" } }] },
                        { "type": "text", "text": " and ", "marks": [] },
                        { "type": "text", "text": "code", "marks": [{ "type": "code" }] }
                    ]
                },
                {
                    "type": "blockquote",
                    "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "No silent writes" }] }]
                },
                {
                    "type": "codeBlock",
                    "attrs": { "language": "ts" },
                    "content": [{ "type": "text", "text": "const ok = true;" }]
                }
            ]
        });

        assert_eq!(
            prosemirror_to_markdown(&doc),
            "Use **scoped** [_tokens_](https://example.com) and `code`\n\n> No silent writes\n\n```ts\nconst ok = true;\n```"
        );
    }

    #[test]
    fn parses_and_serializes_launch_plan_markdown() {
        let markdown = "# Launch Plan\n\n- Define beta users\n- Create onboarding flow\n- Connect MCP agent";
        let doc = markdown_to_prosemirror(markdown);

        assert_eq!(prosemirror_to_markdown(&doc), markdown);
    }

    #[test]
    fn parses_and_serializes_task_lists_and_nested_lists() {
        let markdown = "1. Review\n   - [ ] Confirm workspace permissions\n   - [x] Confirm audit events";
        let doc = markdown_to_prosemirror(markdown);

        assert_eq!(prosemirror_to_markdown(&doc), markdown);
    }

    #[test]
    fn parses_and_serializes_marks_links_quotes_and_code_blocks() {
        let markdown = "Use **scoped** [_tokens_](https://example.com) and `code`\n\n> No silent writes\n\n```ts\nconst ok = true;\n```";
        let doc = markdown_to_prosemirror(markdown);

        assert_eq!(prosemirror_to_markdown(&doc), markdown);
    }
}
