# Surface 2: What It Listens On

Audit every network socket, HTTP server, callback listener and Unix domain
socket the codebase opens.

## 1. Locate every listener

Search for server and socket creation across languages (`createServer`,
`.listen(`, `bind(`, `serve`, `--listen`, `--host`, `0.0.0.0`, `::`, `.sock`,
`unix://`). Trace each bind address and flag to its runtime default and CLI
overrides.

## 2. Classify bind scope

- **Loopback only** (`127.0.0.1`, `::1`, `localhost` or owner-only Unix socket):
  not on the wire, so never a `needs-work` finding for missing TLS. Record it
  as loopback-only, verify its local access boundary and inspect any tunnel or
  reverse proxy placed in front of it.
- **Explicit non-loopback or wildcard bind** (`--listen <ip>`, `0.0.0.0`,
  `[::]`): inspect transport encryption, authentication and startup warnings.
  Plain HTTP on a non-loopback IP exposes bearer tokens, launch tickets,
  cookies and payloads on the network unless wrapped in a tunnel (such as
  Tailscale Serve HTTPS or SSH port forwarding).

## 3. Check listener controls

For each listener in scope, verify from source:

- **Transport**: TLS versus plain HTTP/WS; whether a managed HTTPS tunnel option
  exists and is recommended over raw `--listen`.
- **Authentication and request checks**: bearer tokens, single-use exchange
  tickets or challenges (never long-lived secrets in query strings), exact
  `Host` and `Origin` checks (blocking DNS rebinding), body-size limits and
  header/request timeouts.
- **Unix domain sockets**: parent directory owned by the current UID and mode
  `0700`, socket mode `0600`, bounded frame/line sizes, path length check and
  removal on exit.
- **OAuth redirect listeners**: bound strictly to loopback (`127.0.0.1` or
  `[::1]` per RFC 8252 §7.3, never wildcard `0.0.0.0` or `::`), ephemeral
  lifetime, PKCE S256 and `state`/`iss` validation.

## Fix guidance

- `local`: bind loopback by default, refuse wildcard binds unless explicitly
  requested, warn visibly at startup when serving plain HTTP beyond loopback,
  enforce `0700`/`0600` on Unix sockets and reject non-matching `Host`/`Origin`.
- `remote`: terminate TLS in front of any network-facing listener (reverse
  proxy, Tailscale Serve or SSH tunnel) and verify with a wire probe.
- `os`: operator-only firewall or host interface configuration.
