# Vendored Noble crypto

Local, reproducibly bundled MIT-licensed builds used by
`web/offline/webdav-seal.mjs`. No CDN or runtime npm dependency.

- `ciphers-2.5.0.mjs` — `@noble/ciphers@2.5.0`, exports `xchacha20poly1305`
  from `chacha.js`.
- `hashes-2.5.1.mjs` — `@noble/hashes@2.5.1`, exports `argon2id` and
  `argon2idAsync` from `argon2.js`.
- `LICENSE-ciphers.txt`, `LICENSE-hashes.txt` — upstream MIT licenses.

Exact pinned registry tarballs, integrities, bundle SHA-256 values, advisory
check notes and the full rebuild commands are in
[`../../tests/webdav-seal.md`](../../tests/webdav-seal.md).
