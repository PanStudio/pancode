# Surface 1: What Leaves the Machine

Audit every path that sends bytes off the host, the minimum runtime that builds
those connections and every plaintext transport branch.

## 1. Declared runtime floor versus running runtime

Inspect every place that states or checks the minimum runtime version:

- Package manifests (`package.json` `engines`, `pyproject.toml`, `go.mod`,
  `Cargo.toml`), version files (`.nvmrc`, `.tool-versions`), pre-link launcher
  guards, installer scripts, remote host-check snippets, build targets and CI
  matrices.
- Compare the **lowest** allowed version against primary release notes at run
  time for: (a) default hybrid TLS key exchange (`X25519MLKEM768` as the first
  ClientHello `key_share`) and (b) native post-quantum crypto APIs (`ML-KEM`,
  `ML-DSA`) when the codebase needs them.
- A passing probe on the developer's own machine never clears an older declared
  floor that ships or accepts classical-only builds.

## 2. Plaintext transport classifiers and call sites

Search for `http://`, `ws://`, URL validators and IP-range classifiers
(`localhost`, `127.`, `192.168`, `10.`, `172.`, `100.64`, `fc00`, `fe80`).
Read every branch and trace every caller:

- **Private/LAN addresses** (RFC 1918 `10/8`, `172.16/12`, `192.168/16`,
  link-local, IPv6 ULA): plain HTTP or `ws://` crosses the LAN in the clear
  unless tunneled. Flag classifiers that stay silent on private/LAN addresses
  (`isPrivateHost` returning true to suppress warnings), while avoiding hard
  blocks on self-hosted LAN servers unless the protocol forbids plaintext.
- **Shared address space (`100.64.0.0/10`, RFC 6598)**: used by both ISP CGNAT
  and overlay VPNs such as Tailscale. Never silence it as loopback and never
  call it "public" or guaranteed encrypted; warn on all non-loopback plaintext
  and state that HTTP itself provides no encryption unless a tunnel protects it.
- **Coverage and timing**: check every place endpoints enter the system
  (interactive setup, quick connect, non-interactive flags, config import,
  external editor, auto-discovery, project trust cards, agent config tools and
  diagnostics/`doctor`). Warnings must appear before any credentialed probe or
  test request.
- **Strict surfaces**: verify that remote tool servers, signed catalog fetches
  and remote setup imports refuse non-loopback `http://` (and redirects away
  from `https://`).

## 3. Outbound emission map

Search for network primitives (`fetch`, `node:http`, `node:https`, `node:tls`,
`node:net`, `curl`, `wget`, `ssh`, `git`, HTTP client libraries) and record for
each distinct path:

- **Trigger**, **payload** (prompts, tokens, metadata, files), **destination**,
  **consent**, **transport** (`https`, `http`, `ssh`, vendor-managed) and **off
  switch** (separating monitor switches from auto-install switches).
- Separate **actual sends**, **disabled or dormant paths** (transport unset or
  upload flag disabled) and **local-only retention**.
- Check user-facing docs for claims contradicted by the emission map (such as
  claiming zero outbound traffic while running an automatic update check).

## 4. Wire probes (only when in scope)

- When local runtime probes are in scope, run
  `node <skill_dir>/scripts/tls-probe.mjs --self` to read this runtime's first
  ClientHello `key_share` on loopback (`supported_groups` alone or a
  server-triggered retry is not proof of hybrid-first client behavior).
- Only when the operator explicitly names remote hosts, run
  `node <skill_dir>/scripts/tls-probe.mjs --host <host[:port]>` (control,
  hybrid-only and default offer, with no credentials and no HTTP request).
  The probe returns `hybrid-refused` on a proven peer TLS alert; map that to
  `vendor-owned` only when a vendor owns the host (`needs-work` when you own
  it). Never run bare SSH login commands against remote hosts; inspect local
  SSH client capabilities (`ssh -Q kex`) when local probes are in scope, or
  rely on operator-provided `sshd -T` / `ssh -vv` observations, else `unknown`.
- Do not perform external web lookups when scope is repository-only; record
  `unknown` for any perishable version floor that cannot be verified locally.
- Failed control handshake, proxy refusal, reset, timeout, contradictory
  outcomes or unrecognized group is always `unknown`, never a refusal finding.

## Fix guidance

- `local`: raise runtime floor across manifests, guards, installers, remote
  checks, build targets and CI; unify plaintext warnings in one pure helper;
  enforce HTTPS on strict fetches.
- `remote`: upgrade TLS termination or enable hybrid groups on owned servers.
- `os`: operator-only upgrade of system OpenSSL, OpenSSH or distro packages.
