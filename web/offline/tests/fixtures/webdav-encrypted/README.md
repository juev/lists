# Native Rust format-4 encrypted fixture (WW8–WW9)

A small disposable storage produced by the original Rust core
(`lists_core::Store::encrypt_storage`) from the checked-in native format-2
fixture `../webdav/vault`, followed by one encrypted tail edit and sync.

- `vault/lists/vault.json`: format 4 header, vault id
  `01a2a4ce-fed9-731a-bbfb-12f5700d4ca4`, synthetic test passphrase recorded in
  `manifest.json`.
- `vault/lists/snap/48d87291afd4-0000000001.jsonl`: encrypted gzip snapshot
  (159 registers, covers `1472e9d06223:2` and `48d87291afd4:1`), sealed under
  its logical path.
- `vault/lists/log/48d87291afd4-0000000001.snap`: empty clear snapshot marker.
- `vault/lists/log/48d87291afd4-0000000002.jsonl`: encrypted four-change tail
  log of the new encrypted-tail task.

All files are test-only synthetic data. The passphrase and wrapped data key are
fixture inputs, not secrets; `manifest.json` pins file sizes and SHA-256.
