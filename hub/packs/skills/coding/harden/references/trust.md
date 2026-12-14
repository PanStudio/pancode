# Surface 3: What It Trusts

Audit compiled trust roots, signature envelopes, update channels, installers
and dependency provenance.

## 1. Find trust roots and verifiers by primitive

Search by cryptographic API and key encoding, not vendor name:
`createPublicKey`, `verify`, `sign`, `generateKeyPair`, `ed25519`, `ecdsa`,
`rsa`, `ml-dsa`, `slh-dsa`, `spki`, `pkcs8`, `PUBLIC KEY`, `-----BEGIN`,
`envelope`, `signature`, `revok`. Trace every compiled or pinned public key to
every parser and verifier that consumes it (discarding test fixtures while
keeping shipped production keys).

## 2. Compiled classical roots and envelope rollout traps

- **Compiled classical-only trust roots are `needs-work`**: a public key baked
  into shipped software (such as a single Ed25519 root key for update/catalog
  verification) is high priority because deployed clients can only be migrated
  to a post-quantum root while the old key is still trusted.
- Read every signature parser line by line before recommending a new algorithm:
  check for strict length or algorithm checks (such as rejecting any signature
  whose length is not 64 bytes, or rejecting unknown fields/algorithms).
- **Critical rollout rule**: classical Ed25519 signatures are 64 bytes while
  post-quantum ML-DSA signatures are kilobytes (for example ML-DSA-65 is 3,309
  bytes). Adding a post-quantum signature inside an existing strict envelope
  breaks shipped clients and can silently freeze revocation updates.
- **Safe transition patterns**:
  - Ship a detached second signature file (and companion certificate/root
    chain) that old clients never fetch, while new clients require **both** the
    classical and post-quantum chains from their first release (publish the
    detached asset before releasing requiring clients).
  - Or, when a single file is mandatory, ship a tolerant parser release first
    and enable dual signing only after old clients are retired.
- Check cached trust state: ensure upgraded clients do not silently serve an
  old classical-only cache as dual-verified, while keeping prior sequence floors
  and revocations intact during forced refresh.
- Keep compiled trust roots off or gated when a maintainer public key has not
  been supplied; never invent or commit placeholder keys.

## 3. Installers, updates and dependencies

- **Same-origin checksums versus independent provenance**: verifying an archive
  against a `SHA256SUMS` file fetched from the same host/release detects
  corruption, not compromise of the download origin. Note whether releases
  publish independent build attestations (such as GitHub attestations or signed
  manifests) and whether the installer checks them.
- **Compiled pins**: verify SHA-256 pins on first-use assets (WASM grammars,
  readers, helper binaries, models) and check whether optional runtime/package
  installers pin exact versions, check digests and pass `--ignore-scripts`.
- **Override mirrors**: check whether environment overrides (`*_MIRROR`,
  registry URLs) permit `http://` downgrade without warning or hash pinning.

## Fix guidance

- `key`: operator-only offline generation and pinning of new root/signing keys
  on their own machine (give the exact command; never run it for them).
- `local`: add dual-signature verification, detached asset fetch, cache
  revalidation and strict length/sequence/expiry checks.
- `remote`: update release/index signing workflows and publish detached assets
  before shipping clients that require them.
