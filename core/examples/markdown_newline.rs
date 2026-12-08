use std::io;

use lists_core::markdown_newline;
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Input {
    text: String,
    cursor: u32,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(io::stdin().lock())?;
    let edits: Vec<_> = inputs
        .into_iter()
        .map(|input| {
            markdown_newline(input.text, input.cursor)
                .map(|edit| json!({"start": edit.start, "end": edit.end, "text": edit.text, "cursor": edit.cursor}))
        })
        .collect();
    serde_json::to_writer(io::stdout().lock(), &edits)?;
    Ok(())
}
