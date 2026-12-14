# Surface 5: What Its Agents May Do

Audit execution containment, network egress controls, filesystem rails, tool
and plugin trust, unmediated runners and information-flow boundaries.

## 1. Execution containment and fallback behavior

- Locate OS sandbox implementations (Linux bubblewrap/namespaces/seccomp, macOS
  Seatbelt, container runners) and check what happens when a backend is absent,
  degraded or turned off: does the tool refuse, ask the operator or silently
  run unconfined?
- Inventory every host-launched process that runs outside the main shell
  sandbox (typed tools, MCP stdio servers, extension subprocesses, project
  hooks, document readers, scheduled jobs, verification commands) and check
  whether confinement is explicit and visible in diagnostics.

## 2. Network egress controls

- Inspect egress proxies, allowlists and private-IP denylists (`BlockList`,
  RFC 1918/100.64/link-local/loopback checks, DNS rebinding guards, upstream
  proxy credential redaction).
- Check which outbound paths respect a global disable switch and which bypass
  it (for example retrieve tools versus browser automation, sandboxed command
  egress and delegated external CLIs/SDKs).

## 3. Path, authority and information-flow rails

- Verify zero-access paths (`.env`, `~/.ssh`, private keys, credential stores,
  `/proc/*/environ`), read-only paths (safety policy, verifiers, build outputs,
  dependency trees) and operator-only settings that project files, models or
  tools cannot loosen (such as raising autonomy or weakening sandbox mode).
- Where information-flow labeling exists, trace how labels propagate across
  compaction, handoffs, workers and outbound tools, and verify whether external
  unmediated CLIs/SDKs are refused when a source rule restricts destinations.

## 4. Tool, MCP, plugin and read-only admission

- Verify that external tool/MCP servers are admitted by operator trust records
  and explicit action classes (`read`/`execute`/`destructive`), never by a
  server's self-reported hints alone.
- Verify that read-only runs enforce both typed-tool denials and an OS-level
  read-only boundary (refusing uncontained shell commands and unmediated
  delegates).
- Verify that untrusted repository text, tool output and external pages are
  isolated from operator authority and never auto-approve outward actions.

## 5. Sandbox awareness during hardening audits

- Inside a sandboxed shell, direct TCP/TLS handshakes fail (egress proxy only),
  `~/.ssh` is masked (hiding real SSH config) and private addresses are blocked
  unless granted. Never misclassify a sandbox block as a host refusal; record
  `unknown` or request an approved unsandboxed run for explicitly scoped probes.

## Fix guidance

- `local`: tighten path/egress defaults, close read-only or delegation bypasses,
  add missing doctor/trust-card visibility.
- `os`: operator-only installation of sandbox backends (such as `bwrap` or user
  namespace sysctls) on the host.
