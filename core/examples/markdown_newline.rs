use std::io;

use lists_core::{markdown_layout, markdown_newline, MarkdownAlign};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Input {
    text: String,
    cursor: u32,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().nth(1).as_deref() == Some("tables") {
        let notes: Vec<String> = serde_json::from_reader(io::stdin().lock())?;
        let tables: Vec<_> = notes
            .into_iter()
            .map(|note| {
                markdown_layout(note)
                    .tables
                    .into_iter()
                    .map(|table| {
                        let columns: Vec<_> = table.columns.iter().map(|align| match align {
                            MarkdownAlign::None => "",
                            MarkdownAlign::Left => "left",
                            MarkdownAlign::Center => "center",
                            MarkdownAlign::Right => "right",
                        }).collect();
                        let rows: Vec<_> = table.rows.iter().map(|row| {
                            json!({"header": row.header, "cells": row.cells.iter().map(|cell| [cell.start, cell.end]).collect::<Vec<_>>()})
                        }).collect();
                        json!({"start": table.start, "end": table.end, "columns": columns, "rows": rows})
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        serde_json::to_writer(io::stdout().lock(), &tables)?;
        return Ok(());
    }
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
