# agy-any

`agy-any` connects Antigravity CLI (`agy`) in ACP mode to AnyRouter's unary Gemini endpoint inside Paseo.

## Language

**Unary Gateway**:
The local in-process HTTP server that accepts streaming or unary Gemini requests from `agy`, translates streaming requests into non-streaming upstream AnyRouter calls, and keeps the client alive with SSE heartbeats until a complete response arrives.
_Avoid_: proxy, bridge, relay

**Thought Signature**:
An opaque signature attached to Gemini reasoning parts (`thoughtSignature` / `thought_signature`) that AnyRouter may suffix with routing data and that the Unary Gateway wraps in a versioned base64 envelope so it survives `agy` session persistence.
_Avoid_: reasoning token, opaque blob

**Thinking Policy**:
The per-session selection of a model's allowed thinking levels (`low`, `medium`, `high`, `xhigh`), preserving the user's preferred level across model switches while locking the effective level for the duration of an active turn.
_Avoid_: reasoning budget, thought option

**Stream Error Frame**:
The AGY-compatible error payload emitted after HTTP 200 SSE headers are flushed: a normalized JSON error envelope written without a `data:` prefix and terminated by closing the chunked stream without `0\r\n\r\n`.
_Avoid_: SSE error event, error chunk

**Gateway Key File**:
The host-local `0o600` single-line file storing the user's AnyRouter credential outside Paseo's general settings document.
_Avoid_: secret store, token file

**Preflight Check**:
An explicit verification of `agy` availability, Gateway Key File validity, and upstream AnyRouter reachability before a session turn fails.
_Avoid_: health ping, startup test
