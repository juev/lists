use std::io;

use lists_core::{markdown_layout, markdown_newline, MarkdownAlign, MarkdownKind, MarkdownTable};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Input {
    text: String,
    cursor: u32,
}

fn table_value(table: MarkdownTable, include_block: bool) -> serde_json::Value {
    let columns: Vec<_> = table
        .columns
        .iter()
        .map(|align| match align {
            MarkdownAlign::None => "",
            MarkdownAlign::Left => "left",
            MarkdownAlign::Center => "center",
            MarkdownAlign::Right => "right",
        })
        .collect();
    let rows: Vec<_> = table.rows.iter().map(|row| {
        json!({"header": row.header, "cells": row.cells.iter().map(|cell| [cell.start, cell.end]).collect::<Vec<_>>()})
    }).collect();
    let mut value = json!({"start": table.start, "end": table.end, "columns": columns, "rows": rows});
    if include_block {
        value["block"] = json!(table.block);
    }
    value
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().nth(1).as_deref() == Some("layout") {
        let notes: Vec<String> = serde_json::from_reader(io::stdin().lock())?;
        let layouts: Vec<_> = notes
            .into_iter()
            .map(|note| {
                let layout = markdown_layout(note);
                let blocks: Vec<_> = layout.blocks.into_iter().map(|b| [b.start, b.end]).collect();
                let spans: Vec<_> = layout
                    .spans
                    .into_iter()
                    .map(|s| {
                        let (kind, extra) = match s.kind {
                            MarkdownKind::Heading { level } => ("heading", json!({"level": level})),
                            MarkdownKind::Strong => ("strong", json!({})),
                            MarkdownKind::Emphasis => ("emphasis", json!({})),
                            MarkdownKind::Strikethrough => ("strikethrough", json!({})),
                            MarkdownKind::Code => ("code", json!({})),
                            MarkdownKind::CodeBlock => ("code_block", json!({})),
                            MarkdownKind::Quote => ("quote", json!({})),
                            MarkdownKind::Link { url } => ("link", json!({"url": url})),
                            MarkdownKind::ListMarker { ordered } => ("list_marker", json!({"ordered": ordered})),
                            MarkdownKind::QuoteMarker => ("quote_marker", json!({})),
                            MarkdownKind::Checkbox { checked } => ("checkbox", json!({"checked": checked})),
                            MarkdownKind::Rule => ("rule", json!({})),
                            MarkdownKind::TableRow => ("table_row", json!({})),
                            MarkdownKind::Markup => ("markup", json!({})),
                        };
                        let mut span = json!({"start": s.start, "end": s.end, "block": s.block, "kind": kind});
                        span.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
                        span
                    })
                    .collect();
                let tables: Vec<_> = layout
                    .tables
                    .into_iter()
                    .map(|table| table_value(table, true))
                    .collect();
                json!({"spans": spans, "blocks": blocks, "tables": tables})
            })
            .collect();
        serde_json::to_writer(io::stdout().lock(), &layouts)?;
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("tables") {
        let notes: Vec<String> = serde_json::from_reader(io::stdin().lock())?;
        let tables: Vec<_> = notes
            .into_iter()
            .map(|note| {
                markdown_layout(note)
                    .tables
                    .into_iter()
                    .map(|table| table_value(table, false))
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
