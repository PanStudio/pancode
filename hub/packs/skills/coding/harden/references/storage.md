# Surface 4: What It Keeps

Audit encrypted exports, ciphertexts at rest, stored credentials, logs,
journals, backups and outbound redaction.

## 1. Find encryption and sealing by primitive

Search by cryptographic primitive across languages (`diffieHellman`, `ecdh`,
`x25519`, `x448`, `p-256`, `createCipheriv`, `createDecipheriv`, `hkdf`,
`encapsulate`, `decapsulate`, `seal`, `encrypt`, `decrypt`, `age`, `gpg`,
`secretbox`). Trace every call site to its real consumer:

- Discard test-only vectors and redaction regexes.
- **Keep dormant or feature-flagged product formats**: an encrypted export,
  backup or gist-sharing format that is currently turned off is still a high
  priority if it relies only on classical key agreement (`X25519`, `ECDH`,
  `RSA`), because once enabled, anyone with the ciphertext can record it and
  decrypt it later. Changing the format before first enablement avoids
  migration debt.
- **Hybrid construction rule**: recommend a published hybrid KEM specification
  such as X-Wing (IETF `draft-connolly-cfrg-xwing-kem`, combining `X25519` +
  `ML-KEM-768` and verified against its test vectors), never a bespoke ad-hoc
  combiner. Verify domain separation, AEAD associated data (authenticating
  version, IDs, key ID and kind), strict length/encoding validation and
  key-expiry checks.

## 2. Credentials and tokens at rest

Locate every file that stores API keys, OAuth tokens, refresh tokens or signing
secrets (`credentials.*`, `.env`, auth storage backends, browser storage).

- Verify file permissions (`0600` on POSIX), parent directory mode (`0700`),
  Windows owner-only DACLs, atomic locked writes and zero-access agent path
  rules.
- **Keychain assessment**: before recommending an OS keychain migration, weigh
  what it protects against (copied files, dotfile sync, unencrypted backups)
  versus what it does not protect against (compromised code running as the same
  unlocked user), plus platform friction (macOS access prompts and locked
  keychains, missing Linux Secret Service / D-Bus over SSH or WSL, headless
  workers and HPC login nodes). Prefer owner-only files and env vars by default
  when headless/SSH workflows are first-class; treat desktop keychain storage
  as an explicit opt-in.

## 3. Journals, sessions, logs and redaction

- Inspect session ledgers, telemetry journals, caches and crash logs for file
  modes (`0600`/`0700`), plaintext prompt/tool retention and rotation/pruning.
- Inspect redactors and report scrubbers (`redact`, `scrub`, `canary`,
  `secret-shapes`) for blind spots: short identifiers, non-local hostnames
  (fleet/LAN machines), reserved-word bypasses and unredacted URL query strings
  or error messages.
- Never print secret values or raw credential files; cite `path:line` only.

## Fix guidance

- `key`: operator-only generation of new recipient keypairs or re-encryption of
  stored secrets (never generate or embed real private keys).
- `local`: upgrade sealed export format and spec vector, tighten file/dir modes
  and ACLs, fix redaction blind spots.
- `os`: operator-only disk encryption or OS keychain policy changes.
