# Terminate AGY Stream Error Frames without `data:` prefix or final chunk

Status: accepted

When an upstream or transport failure occurs after HTTP 200 `text/event-stream` headers have already been flushed to `agy`, the Unary Gateway writes a single normalized JSON error chunk with no `data:` prefix and destroys the response stream without emitting the chunked terminator `0\r\n\r\n`.

## Consequences

- This intentionally looks like an incomplete HTTP chunked SSE response because `agy` parses raw in-stream JSON error envelopes and requires an aborted stream to treat the turn as failed rather than an empty completion.
- Do not "fix" this to emit `data:` lines or a clean `0\r\n\r\n` terminator without re-verifying against the target Antigravity CLI version; regression tests assert this exact wire format.
