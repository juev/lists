# Browser format-4 seal codec checks and vendor bundle

Bounded codec for Lists encrypted storage format 4 (`S54–S55`, `WW8–WW9`).
It wraps/unlocks/rewraps the 32-byte data key with Argon2id and
XChaCha20-Poly1305, seals/opens authenticated `LSE1` chunks under the logical
path, and maps attachment blob paths with the HMAC-derived name. It performs no
network, storage, persistence, logging, or product-integration work.

## Run

```sh
node --check web/offline/webdav-seal.mjs
node --check web/offline/tests/webdav-seal.mjs
node web/offline/tests/webdav-seal.mjs
```

Pure Node checks; no npm install or Chromium needed for the test itself. The
test uses only local files under `web/offline/`. It typically takes 10–20 seconds on the development host
because it exercises Argon2id at the production 64 MiB / 3 pass / 1 lane cost.

## Codec API

All module imports are relative and browser-ESM safe. `WebdavSealError` has a
string `code`: `invalid-input`, `vault-unreadable`, `wrong-passphrase`,
`too-large`, `key-derivation-failed`.

- `sealedLength(plainBytes)` — exact sealed byte count for a plaintext length.
- `generateDataKey()` — 32 random bytes from Web Crypto.
- `wrapDataKey(passphrase, vaultId, dataKey)` → `{ salt, nonce, key }` base64.
- `unlockDataKey(passphrase, vaultId, wrapped)` → `Uint8Array(32)` or `null`
  for a wrong passphrase/vault or changed ciphertext; malformed wrapped fields
  throw `vault-unreadable`.
- `rewrapDataKey(currentPassphrase, nextPassphrase, vaultId, wrapped)` →
  `{ dataKey, wrapped }`; throws `wrong-passphrase` if the old passphrase fails.
- `createSealedKeys(dataKey)` → `{ seal, open, sealedLength, blobName,
  physicalPath }` key ring for fixture/migration use.
- `createSealedVaultContext(dataKey, vaultId, wrapped)` → frozen context with
  `vaultId`, `wrapped`, `fingerprint`, `seal`, `open`, `sealedLength`,
  `blobName`, `physicalPath`, `rewrap(nextPassphrase)`. `rewrap` returns a new
  context using the same data key with new salt/nonce and therefore a new
  header fingerprint.
- `unlockSealedVault(passphrase, vaultId, wrapped)` → same context, or throws
  `wrong-passphrase`/`vault-unreadable`.
- `context.seal(logicalPath, plainBytes)` → sealed `Uint8Array`.
- `context.open(logicalPath, sealedBytes, { maxPlainBytes = 0 } = {})` →
  `Uint8Array` or `null` on wrong key/path/tamper/cut; `maxPlainBytes` bounds
  the plaintext and throws `too-large` when exceeded (0 means no limit).
- `context.blobName(sha256)` → async 64-char HMAC name; `context.physicalPath
  (path)` → async storage path (`lists/blobs/aa/<hash>` → `lists/blobs/xx/<hmac>`).
- `context.fingerprint` is an HMAC under the domain-separated subkey
  `HMAC(dataKey, "lists browser session pin")` over the public header fields.
  It is a session identity pin only, not replay protection, and contains no
  reversible key material.

## Rust fixtures and interoperability

`web/offline/tests/webdav-seal.mjs` embeds the original fixtures from
`core/src/sync/seal.rs`:

- wrapped key `twtGQyiD105Yaq3g3B5Phw==` / `obn7...` / `rzWY...` with
  passphrase `correct horse`, vault `vault-1` → data key `0x05` × 32;
- `LSE1` file `TFN...Spkl` with data key `0x07` × 32, path `lists/log/a` →
  `the first sealed file`;
- blob name for `e3b0...b855` → `58ca...68d9`.

Exact Rust sealing output was also pinned with the original `seal.rs` code
compiled in a disposable scratch harness (only the random prefix was made a
fixed fixture hook). With data key `0x07` × 32, logical path `lists/log/a`,
fixed prefix `101112131415161718191a1b1c1d1e1f202122`, and plaintext
`i % 251`, the checked sealed length / SHA-256 pairs are:

| plain bytes | sealed bytes | sealed SHA-256 |
| --- | --- | --- |
| 0 | 39 | `ac71e1ab...fd120662` |
| 1 | 40 | `5914e6ab...6f739b49` |
| 65535 | 65574 | `1781aa52...dde4cab9` |
| 65536 | 65575 | `8fb74013...8654bf84` |
| 65537 | 65592 | `efc67a19...478958` |
| 196608 | 196679 | `e94f35dc...f43c65c5` |
| 196613 | 196700 | `6df80ef0...fd90fa68` |

Also pinned: path `lists/log/задача` with `hello` → 44 bytes, SHA-256
`198f1d9f...efdaa0`; blob logical path `lists/blobs/e3/e3b0...b855` with
`the first sealed file` → 60 bytes, SHA-256 `73eaa57e...4c7f7`. The same
scratch harness opened the JS output (random prefix, 2×64 KiB + 137 bytes) and
unwrapped a JS-wrapped key, confirming Rust ↔ browser byte compatibility.

## Vendor bundle provenance and rebuild

Only established, pinned Noble packages are used: `@noble/ciphers@2.5.0`
(XChaCha20-Poly1305) and `@noble/hashes@2.5.1` (Argon2id). Advisory checks on
2026-12-24: `npm audit` reported 0 vulnerabilities and OSV returned no
advisories for either package; 2.5.0/2.5.1 release notes mention minor issues
fixed by Anthropic/GLM Openvuln and no high severity. Web Crypto supplies
`getRandomValues` and HMAC-SHA256; no CDN is used.

Registry metadata:

- `@noble/ciphers@2.5.0` tarball
  `https://registry.npmjs.org/@noble/ciphers/-/ciphers-2.5.0.tgz`,
  integrity `sha512-8GB6VZwFrAex77/Mu3UBHhoTKxod8lc0yXxoGyhhyp9uXDLBVE4LoIQCJyOcQInmU7s7GcT0jqa3Vm7aTu7Xww==`,
  shasum `375b8d9c5fb73c2d7a7333d4ed3f942ef193ee46`, MIT.
- `@noble/hashes@2.5.1` tarball
  `https://registry.npmjs.org/@noble/hashes/-/hashes-2.5.1.tgz`,
  integrity `sha512-mhnBGOEFngMqupzVZ3fN0kiDrb5SMM9mXnG3FE4FlUSR+wRlaUr1P5GGvTc7aaiZfW5ZtDwPMILuy7IyNpIE4g==`,
  shasum `28ca68ac4244b2f989330d09c70d9d9e28acf594`, MIT.

Bundled files (from `web/offline/vendor/noble/`):

- `ciphers-2.5.0.mjs` — SHA-256
  `619a55d62b0450689024408638a73a56f6b0018d3612665e12ec7c76ebd2d2f3`
- `hashes-2.5.1.mjs` — SHA-256
  `0ed53d0db8d835f0987546fb63ffbfea6da072a4433c658ee4accb1907fb2720`
- `LICENSE-ciphers.txt`, `LICENSE-hashes.txt` — upstream MIT texts.

Reproduce with pinned versions and esbuild (`REPO` = repository root):

```sh
SCRATCH=$(mktemp -d)
cd "$SCRATCH"
npm init -y
npm install --no-audit --no-fund --save-exact \
  @noble/ciphers@2.5.0 @noble/hashes@2.5.1 esbuild@0.28.2
printf '%s\n' "export { xchacha20poly1305 } from '@noble/ciphers/chacha.js';" \
  > entry-ciphers.mjs
printf '%s\n' "export { argon2id, argon2idAsync } from '@noble/hashes/argon2.js';" \
  > entry-hashes.mjs
mkdir -p "$REPO/web/offline/vendor/noble"
./node_modules/.bin/esbuild entry-ciphers.mjs --bundle --format=esm \
  --platform=browser --target=es2020 --legal-comments=inline \
  --banner:js='/*! @noble/ciphers 2.5.0 (chacha.js) - MIT License - Copyright (c) 2022 Paul Miller (https://paulmillr.com), Copyright (c) 2016 Thomas Pornin */' \
  --outfile="$REPO/web/offline/vendor/noble/ciphers-2.5.0.mjs"
./node_modules/.bin/esbuild entry-hashes.mjs --bundle --format=esm \
  --platform=browser --target=es2020 --legal-comments=inline \
  --banner:js='/*! @noble/hashes 2.5.1 (argon2.js) - MIT License - Copyright (c) 2022 Paul Miller (https://paulmillr.com) */' \
  --outfile="$REPO/web/offline/vendor/noble/hashes-2.5.1.mjs"
cp node_modules/@noble/ciphers/LICENSE "$REPO/web/offline/vendor/noble/LICENSE-ciphers.txt"
cp node_modules/@noble/hashes/LICENSE "$REPO/web/offline/vendor/noble/LICENSE-hashes.txt"
sha256sum "$REPO/web/offline/vendor/noble/"*.mjs
```
