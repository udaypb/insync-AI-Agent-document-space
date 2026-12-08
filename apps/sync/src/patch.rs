use similar::{ChangeTag, TextDiff};

#[derive(Clone, Debug, serde::Serialize)]
pub struct PatchInstruction {
    pub operation: String,
    pub old_index: Option<usize>,
    pub new_index: Option<usize>,
    pub value: String,
}

/// Computes the diff between the current markdown and the agent-proposed markdown
pub fn calculate_patch(current_markdown: &str, proposed_markdown: &str) -> Vec<PatchInstruction> {
    let diff = TextDiff::from_lines(current_markdown, proposed_markdown);
    let mut instructions = Vec::new();

    for change in diff.iter_all_changes() {
        let operation = match change.tag() {
            ChangeTag::Delete => "delete",
            ChangeTag::Insert => "insert",
            ChangeTag::Equal => "equal",
        };

        instructions.push(PatchInstruction {
            operation: operation.to_string(),
            old_index: change.old_index(),
            new_index: change.new_index(),
            value: change.to_string_lossy().to_string(),
        });
    }

    instructions
}

/// Audit compares Markdown lines with equivalent terminal-newline treatment.
/// Otherwise appending a block makes the former final line look replaced.
pub fn calculate_audit_patch(before: &str, after: &str) -> Vec<PatchInstruction> {
    fn lines(value: &str) -> String {
        if value.is_empty() || value.ends_with('\n') { value.to_string() } else { format!("{value}\n") }
    }
    calculate_patch(&lines(before), &lines(after))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_reports_only_added_lines() {
        let diff = calculate_audit_patch("# Title\n\nExisting.", "# Title\n\nExisting.\n\n## New");
        let changed: Vec<_> = diff.iter().filter(|part| part.operation != "equal").collect();
        assert!(changed.iter().all(|part| part.operation == "insert"));
        assert!(changed.iter().any(|part| part.value.contains("## New")));
    }
}
