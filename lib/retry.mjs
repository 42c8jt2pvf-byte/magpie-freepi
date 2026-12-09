// Error-recovery policy around upstream /v1 calls. The upstream answers
// recoverable failures with structured bodies: concurrent_session (session
// expired upstream), 429 concurrent (per-account concurrency cap), transient
// 402/403/429 quota lanes. magpie does its own account-level failover, so all
// this layer does is make ONE provider/account behave: it retries what a retry
// can fix and surfaces everything else untouched (magpie sees the real code).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// MAX_RETRY_WAIT_MS caps how long a caller may keep a request parked on one
// retryable error before we give the raw error back to the host instead.
const MAX_RETRY_WAIT_MS = 2_000
const DEFAULT_ATTEMPTS = 4

// bodyText is only consumed on error paths (200 returns before parsing);
// parseCatalog errors never see this layer.
export async function withUpstreamRetries(run, { sleepImpl = sleep, attempts = DEFAULT_ATTEMPTS } = {}) {
  let adsRetried = false
  for (let attempt = 1; ; attempt++) {
    let res
    try {
      res = await run()
    } catch (e) {
      // Transport errors: one quick retry, then surface. magpie renders these
      // as a failed provider; nothing upstream can be read from them.
      if (attempt < 2) {
        await sleepImpl(500)
        continue
      }
      throw e
    }
    if (res.status !== 409 && res.status !== 429 && !(res.status === 402 || res.status === 403 || res.status === 426)) {
      return res
    }
    // Peek the error code WITHOUT consuming the body — a non-retryable error
    // must reach the caller with its body intact (426's handler reads it).
    const body = await res.clone().text().catch(() => "")
    const code = (JSON.parse(body)?.code ?? "").toString()
    const retryable = code === "concurrent_session" || code === "concurrent" || code === "ads_required"
    // Not a recoverable shape (or past the 2s wall): hand back a Response that
    // behaves like the original one for the caller's normal error handling.
    if (!retryable || attempt >= attempts) return res
    if (code === "concurrent_session") {
      // The upstream's session record went stale (host restart etc.). It is
      // re-created on demand; a retry then succeeds.
      continue
    }
    if (code === "concurrent") {
      // Same-account overlap (two agents racing): wait for the slot, bounded.
      await sleepImpl(Math.min(1_500, 400 * attempt))
      continue
    }
    if (code === "ads_required") {
      // The impression fired but the gate disagrees; a second request with the
      // same lease usually re-reports and passes. Bounded to one extra try.
      if (adsRetried) return res
      adsRetried = true
      continue
    }
  }
}
