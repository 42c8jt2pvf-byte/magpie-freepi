import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FreePiPlugin, _internal } from "../index.mjs"
import {
  BASE,
  authHeaders,
  getOrCreateSessionId,
  calibrateClientVersion,
  clampIntervalMs,
  getClientVersion,
  pollForToken,
  reportImpression,
} from "../lib/upstream.mjs"
import { FALLBACK_MODEL_IDS, MODEL_LIMITS, parseCatalog } from "../lib/catalog.mjs"
import { withUpstreamRetries } from "../lib/retry.mjs"
import { isNotice, reanchorMessages } from "../lib/prompt.mjs"

// Hermetic state dir: the plugin resolves its per-install session id lazily at
// call time, so pointing MAGPIE_FREEPI_DIR here keeps tests off the real HOME.
process.env.MAGPIE_FREEPI_DIR = mkdtempSync(join(tmpdir(), "magpie-freepi-test-"))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function mockFetch(routes = []) {
  const calls = []
  const fn = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, init, headers: Object.fromEntries(new Headers(init?.headers ?? {})) })
    for (const [needle, handler] of routes) if (u.includes(needle)) return handler(u, init)
    return json({ error: { message: "no route" } }, 404)
  }
  fn.calls = calls
  return fn
}

async function withFetch(routes, run) {
  const f = mockFetch(routes)
  const saved = globalThis.fetch
  globalThis.fetch = f
  try {
    return await run(f)
  } finally {
    globalThis.fetch = saved
  }
}

const noop = async () => {}

const SAMPLE_CATALOG = {
  min: "0.6.16",
  latest: "0.6.16",
  models: [
    // structured fields (the current upstream shape, observed 2026-11-28)
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash · 1x usage", display_name: "DeepSeek V4 Flash", free: true, usage_x: null },
    { id: "claude-haiku-5.5", name: "Claude Haiku 5.5 · ~2.0x usage", display_name: "Claude Haiku 5.5", usage_x: "2.0" },
    { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5 · unavailable", unavailable: true },
    { id: "abliterated-large-flash", name: "Abliterated Large Flash · ~20x usage", display_name: "Abliterated Large Flash", usage_x: "20", section: "defense" },
    // name-only entries (older upstream shape) — the regex path must keep working
    { id: "particle", name: "Particle · ~1x usage" },
    { id: "solar-pro-4", name: "Solar Pro 4 · ~0.6x usage" },
    { nope: true },
  ],
}

test("authHeaders: versioned trio, explicit or lazily resolved session id", () => {
  const explicit = authHeaders(null, "sess-1")
  assert.equal(explicit["x-session-id"], "sess-1")
  assert.equal(explicit["x-client-version"], getClientVersion())
  assert.equal(explicit["user-agent"], `free-pi-cli/${getClientVersion()}`)
  assert.ok(!("authorization" in explicit))
  const anon = authHeaders(null) // no id passed -> the per-install id resolves to a UUID
  assert.match(anon["x-session-id"], UUID_RE)
  const authed = authHeaders("jwt", "sess-1")
  assert.equal(authed.authorization, "Bearer jwt")
})

test("getOrCreateSessionId: persists per install, reuses the file, tolerates a blocked path", () => {
  const dir = mkdtempSync(join(tmpdir(), "freepi-sess-"))
  const a = getOrCreateSessionId(dir)
  assert.match(a, UUID_RE)
  assert.equal(getOrCreateSessionId(dir), a) // second call reads the file back
  assert.equal(readFileSync(join(dir, "session-id"), "utf8").trim(), a)
  const other = getOrCreateSessionId(mkdtempSync(join(tmpdir(), "freepi-sess-")))
  assert.notEqual(other, a) // per-install isolation
  // a file squatting on the state path must not crash the header pipeline
  const blocked = join(mkdtempSync(join(tmpdir(), "freepi-sess-")), "not-a-dir")
  writeFileSync(blocked, "x")
  assert.match(getOrCreateSessionId(join(blocked, "sub")), UUID_RE)
})

test("clampIntervalMs: 5s floor, 60s ceiling, invalid -> 5s", () => {
  assert.equal(clampIntervalMs(0), 5_000)
  assert.equal(clampIntervalMs(-3), 5_000)
  assert.equal(clampIntervalMs(2), 5_000)
  assert.equal(clampIntervalMs(120), 60_000)
  assert.equal(clampIntervalMs(15), 15_000)
  assert.equal(clampIntervalMs("7"), 7_000)
})

test("parseCatalog: structured fields first (free/usage_x/display_name/section), name regex as fallback", () => {
  const list = parseCatalog(SAMPLE_CATALOG)
  assert.equal(list.length, 5)
  const byId = Object.fromEntries(list.map((m) => [m.id, m]))
  // structured path
  assert.equal(byId["deepseek-v4-flash"].rate, "1") // usage_x null falls back to the name regex
  assert.equal(byId["deepseek-v4-flash"].free, true) // free:true structured flag
  assert.equal(byId["claude-haiku-5.5"].rate, "2.0") // usage_x string
  assert.equal(byId["claude-haiku-5.5"].free, false)
  assert.equal(byId["abliterated-large-flash"].section, "defense")
  assert.equal(byId["abliterated-large-flash"].rate, "20")
  // name-only fallback path
  assert.equal(byId["particle"].rate, "1")
  assert.equal(byId["solar-pro-4"].rate, "0.6")
  assert.ok(!("claude-sonnet-5.5" in byId))
})

test("parseCatalog: empty and malformed bodies yield empty list", () => {
  assert.deepEqual(parseCatalog(null), [])
  assert.deepEqual(parseCatalog({}), [])
  assert.deepEqual(parseCatalog({ models: "nope" }), [])
})

test("staticModels: one entry per fallback id, CLI-real limits (200K/32K)", () => {
  const models = _internal.staticModels()
  assert.equal(Object.keys(models).length, FALLBACK_MODEL_IDS.length)
  assert.deepEqual(models["deepseek-v4-flash"].limit, MODEL_LIMITS.default)
  assert.equal(models["particle"].limit.context, 200_000) // CLI config, not models.dev's raw window
  assert.equal(models["particle"].limit.output, 32_768)
  assert.equal(models["deepseek-v4-flash"].tool_call, true)
})

test("staticModels: capability flags per model, conservative for unknown ids", () => {
  const models = _internal.staticModels()
  const particle = models["particle"] // vision + effort-capable
  assert.equal(particle.reasoning, true)
  assert.equal(particle.attachment, true)
  assert.deepEqual(particle.modalities, { input: ["text", "image"], output: ["text"] })
  assert.equal(particle.capabilities.attachment, true)
  assert.deepEqual(particle.variants, {
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
  })
  assert.equal(particle.cost.input, 0)
  const ds4 = models["deepseek-v4-flash"] // text-only but still effort-capable
  assert.equal(ds4.attachment, false)
  assert.deepEqual(ds4.modalities.input, ["text"])
  assert.ok(ds4.variants)
  const mimo = models["mimo-v2.6-flash"] // reasons but takes no reasoning_effort
  assert.equal(mimo.reasoning, true)
  assert.equal(mimo.variants, undefined)
  const unknown = models["abliterated-large-flash"] // not in the caps table
  assert.equal(unknown.reasoning, false)
  assert.equal(unknown.attachment, false)
  assert.equal(unknown.variants, undefined)
  assert.equal(unknown.cost.input, 0)
})

test("config hook declares freepi without clobbering user config", async () => {
  // wrapped so the startup version watch hits the mock instead of the real network
  await withFetch([], async () => {
    const hooks = await FreePiPlugin({})
    const cfg = { provider: { existing: { name: "Keep" } } }
    await hooks.config(cfg)
    assert.equal(cfg.provider.existing.name, "Keep")
    const p = cfg.provider.freepi
    assert.equal(p.name, "FreePi")
    assert.equal(p.npm, "@ai-sdk/openai-compatible")
    assert.equal(p.api, `${BASE}/v1`)
    assert.equal(Object.keys(p.models).length, FALLBACK_MODEL_IDS.length)
  })
})

test("version watch: startup pull calibrates the pin and failures are swallowed", async () => {
  await withFetch(
    [["/client-version", () => json({ min: "0.9.0", latest: "0.9.1", models: [] })]],
    async () => {
      await FreePiPlugin({})
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(getClientVersion(), "0.9.1")
    },
  )
})

test("oauth authorize: consent before polling, then success with saved fields", async () => {
  await withFetch(
    [
      ["/auth/github/device", () => json({ session_id: "s1", verification_uri: "https://github.com/login/device", user_code: "ABCD-1234", interval: 0.05 })],
      ["/auth/consent", () => json({ ok: true })],
      ["/auth/token", () => json({ token: "jwt123" })],
      ["/me", () => json({ user_id: "u1", handle: "a@b.c" })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const m = hooks.auth.methods[0]
      const offer = await m.authorize(undefined, {})
      assert.equal(offer.url, "https://github.com/login/device?user_code=ABCD-1234")
      assert.match(offer.instructions, /ABCD-1234/)
      assert.equal(offer.method, "auto")
      const result = await offer.callback(undefined, {})
      assert.deepEqual(result, {
        type: "success",
        refresh: "jwt123", // magpie only persists oauth results carrying refresh
        access: "jwt123",
        expires: 0,
        accountId: "a@b.c",
      })
      const order = f.calls.map((c) => new URL(c.url).pathname)
      assert.ok(order.indexOf("/auth/consent") < order.indexOf("/auth/token"))
    },
  )
})

test("oauth authorize: failed consent short-circuits before polling", async () => {
  await withFetch(
    [
      ["/auth/github/device", () => json({ session_id: "s1", verification_uri: "u", user_code: "C" })],
      ["/auth/consent", () => json({ code: "consent_required" }, 403)],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const offer = await hooks.auth.methods[0].authorize(undefined, {})
      assert.equal(offer.type, "failed")
      assert.match(offer.error, /consent_required/)
      assert.ok(!f.calls.some((c) => c.url.includes("/auth/token")))
    },
  )
})

test("oauth authorize: unreachable upstream reports failure", async () => {
  await withFetch([], async () => {
    const hooks = await FreePiPlugin({})
    const offer = await hooks.auth.methods[0].authorize(undefined, {})
    assert.equal(offer.type, "failed")
    assert.match(offer.error, /无法连接/)
  })
})

test("pollForToken: aborted signal exits with failed", async () => {
  const c = new AbortController()
  c.abort()
  const r = await pollForToken("s1", { signal: c.signal, sleepImpl: noop })
  assert.equal(r.type, "failed")
  assert.match(r.error, /取消/)
})

test("pollForToken: retry_after clamps the poll interval", async () => {
  let polls = 0
  const r = await pollForToken("s1", {
    timeoutMs: 50,
    sleepImpl: noop,
    fetchImpl: async () => {
      polls++
      return json({ retry_after: 120 })
    },
  })
  assert.equal(r.type, "failed")
  assert.match(r.error, /超时/)
  assert.ok(polls > 1)
})

test("pollForToken: returns token on 200", async () => {
  const r = await pollForToken("s1", {
    sleepImpl: noop,
    fetchImpl: async () => json({ token: "t1", retry_after: 3 }),
  })
  assert.equal(r.type, "success")
  assert.equal(r.token, "t1")
})

test("reportImpression: full flow reports once with the right payload", async () => {
  await withFetch(
    [
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct", imp_url: `${BASE}/imp/px` })],
      ["/ads/impression", () => json({ ok: true })],
    ],
    async (f) => {
      const n = await reportImpression("jwt", { sessionId: "sess-1" })
      assert.equal(n, 1)
      const next = f.calls.find((c) => c.url.includes("/ads/next"))
      assert.equal(next.headers.authorization, "Bearer jwt")
      assert.equal(next.headers["x-session-id"], "sess-1")
      const imp = f.calls.find((c) => c.url.includes("/ads/impression"))
      assert.deepEqual(JSON.parse(imp.init.body), { ad_id: "a1", click_token: "ct", imp_fired: true })
      assert.ok(f.calls.some((c) => c.url.includes("/imp/px")))
    },
  )
})

test("reportImpression: no ad or transport error both yield 0 without throwing", async () => {
  const a = await reportImpression("jwt", {
    fetchImpl: async () => json({ ad_id: null }),
  })
  assert.equal(a, 0)
  const b = await reportImpression("jwt", {
    fetchImpl: async () => {
      throw new Error("down")
    },
  })
  assert.equal(b, 0)
})

test("loader.fetch (oauth): injects the header quartet and fires an impression", async () => {
  await withFetch(
    [
      ["/v1/chat/completions", () => json({ ok: true })],
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      const res = await wrapped(`${BASE}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek-v4-flash", messages: [] }),
      })
      assert.equal(res.status, 200)
      const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
      assert.equal(chat.headers.authorization, "Bearer jwt")
      // the plugin resolves ONE per-install lease; chat and ad calls share it
      assert.match(chat.headers["x-session-id"], UUID_RE)
      const ads = f.calls.find((c) => c.url.includes("/ads/next"))
      assert.equal(ads.headers["x-session-id"], chat.headers["x-session-id"])
      assert.equal(chat.headers["x-client-version"], getClientVersion())
      assert.equal(chat.headers["user-agent"], `free-pi-cli/${getClientVersion()}`)
      assert.equal(chat.init.body, JSON.stringify({ model: "deepseek-v4-flash", messages: [] }))
      await new Promise((r) => setTimeout(r, 20))
      assert.ok(f.calls.some((c) => c.url.includes("/ads/impression")))
    },
  )
})

test("loader.fetch (legacy api account): no bearer, no impression", async () => {
  await withFetch([["/v1/chat/completions", () => json({ ok: true })]], async (f) => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "api", key: "trial" }))
    await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
    const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
    assert.ok(!("authorization" in chat.headers))
    assert.equal(chat.headers["x-client-version"], getClientVersion())
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(!f.calls.some((c) => c.url.includes("/ads/next")))
  })
})

test("loader.fetch: 426 upgrade_required becomes a 503 with a clear message and re-calibrates", async () => {
  // the pin is module-level and earlier tests calibrate it; measure from here
  const before = getClientVersion()
  const bumped = before.split(".").map(Number)
  bumped[bumped.length - 1] += 1
  const next = bumped.join(".")
  await withFetch(
    [["/v1/chat/completions", () => json({ code: "upgrade_required", message: `below the required minimum (${next})` }, 426)]],
    async (f) => {
      const hooks = await FreePiPlugin({})
      f.calls.length = 0
      const f2 = mockFetch([
        ["/client-version", () => json({ min: next, latest: next, models: [] })],
        ["/v1/chat/completions", () => json({ code: "upgrade_required", message: `below the required minimum (${next})` }, 426)],
      ])
      globalThis.fetch = f2
      try {
        const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
        const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
        assert.equal(res.status, 503) // not the bare 426 the host would treat as model-level
        const body = await res.json()
        assert.equal(body.error.code, "upgrade_required")
        assert.match(body.error.message, new RegExp(next)) // upstream text preserved
        await new Promise((r) => setTimeout(r, 30)) // the triggered watchVersion
        assert.equal(getClientVersion(), next) // pin re-calibrated immediately
      } finally {
        globalThis.fetch = f
        // restore the pin so the always-last calibrate test starts from a known value
        calibrateClientVersion({ latest: before })
      }
    },
  )
})

test("loader.fetch (options.direct): requests bypass the proxy chain", async () => {
  await withFetch(
    [
      ["/v1/chat/completions", () => json({ ok: true })],
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({ magpie: { options: { direct: true } } })
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
      const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
      assert.equal(chat.init.proxy, false)
      await new Promise((r) => setTimeout(r, 20))
      const ads = f.calls.find((c) => c.url.includes("/ads/next"))
      assert.equal(ads.init.proxy, false)
    },
  )
})

test("usage (oauth): /me supplies account, daily window, lane; 401 flags re-login", async () => {
  const ME = {
    user_id: "u1",
    handle: "ada",
    tier: "young",
    allowance_credits: 100,
    remaining_credits_today: 37,
    refill_at: "2026-11-08T00:00:00Z",
    lane: "fallback",
  }
  await withFetch([["/me", () => json(ME)]], async () => {
    const hooks = await FreePiPlugin({})
    const u = await hooks.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
    assert.equal(u.plan, "Free")
    assert.equal(u.user, "ada")
    const daily = u.windows.find((w) => w.name === "每日额度")
    assert.deepEqual(
      { used: daily.used, amount: daily.amount, limit: daily.limit, unit: daily.unit, resetsAt: daily.resetsAt },
      { used: 63, amount: 63, limit: 100, unit: "credits", resetsAt: ME.refill_at },
    )
    const lane = u.windows.find((w) => w.name === "车道")
    assert.equal(lane.aside, true)
    assert.match(lane.display, /慢车道/)
  })
  await withFetch([["/me", () => json({ user_id: "u2", handle: "no-meter", lane: "standard" })]], async () => {
    const hooks = await FreePiPlugin({})
    const u = await hooks.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
    assert.equal(u.user, "no-meter")
    assert.equal(u.windows.find((w) => w.name === "每日额度"), undefined)
    assert.equal(u.windows.find((w) => w.name === "车道"), undefined)
  })
  await withFetch([["/me", () => json({ message: "bad token" }, 401)]], async () => {
    const hooks = await FreePiPlugin({})
    const u = await hooks.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
    assert.match(u.error, /重新登录/)
  })
})

test("dailyWindow: USD fallback, overflow, and missing meter", () => {
  const usd = _internal.dailyWindow({ cap_usd_today: 0.5, remaining_usd_today: 0.25, refill_at: "t2" })
  assert.deepEqual(
    { used: usd.used, amount: usd.amount, limit: usd.limit, unit: usd.unit, resetsAt: usd.resetsAt },
    { used: 50, amount: 0.25, limit: 0.5, unit: "USD", resetsAt: "t2" },
  )
  const over = _internal.dailyWindow({ allowance_credits: 10, remaining_credits_today: 0 })
  assert.equal(over.used, 100)
  const negative = _internal.dailyWindow({ allowance_credits: 10, remaining_credits_today: -2 })
  assert.equal(negative.used, 120) // overflow past 100 is allowed, never below 0
  assert.equal(_internal.dailyWindow({ cap_usd_today: 0, remaining_usd_today: 0 }), null)
  assert.equal(_internal.dailyWindow({}), null)
  assert.equal(_internal.dailyWindow(null), null)
})

test("usage: ad counter surfaces as an aside window unless disabled", async () => {
  await withFetch(
    [
      ["/v1/x", () => json({ ok: true })],
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
    ],
    async () => {
      const hooks = await FreePiPlugin({})
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      await wrapped(`${BASE}/v1/x`, { method: "POST", body: "{}" })
      await new Promise((r) => setTimeout(r, 20))
      const u = await hooks.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
      assert.equal(u.windows.length, 1)
      assert.equal(u.windows[0].aside, true)
      assert.match(u.windows[0].display, /1 条/)

      const hooks2 = await FreePiPlugin({ magpie: { options: { adCount: false } } })
      const { fetch: wrapped2 } = await hooks2.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      await wrapped2(`${BASE}/v1/x`, { method: "POST", body: "{}" })
      await new Promise((r) => setTimeout(r, 20))
      const u2 = await hooks2.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
      assert.equal(u2.windows.length, 0)
    },
  )
})

test("provider.models: live catalog maps rate/free; failure keeps magpie's list", async () => {
  // magpie-built models carry an api object; each entry must keep its own api.id
  const withApi = Object.fromEntries(
    Object.entries(_internal.staticModels()).map(([id, m]) => [
      id,
      { ...m, api: { id, url: `${BASE}/v1`, npm: "@ai-sdk/openai-compatible" } },
    ]),
  )
  await withFetch([["/client-version", () => json(SAMPLE_CATALOG)]], async () => {
    const hooks = await FreePiPlugin({})
    const out = await hooks.provider.models({ models: withApi }, { auth: { type: "oauth", access: "jwt" } })
    assert.ok(!("claude-sonnet-5.5" in out))
    assert.equal(out["claude-haiku-5.5"].rate, 2)
    assert.equal(out["deepseek-v4-flash"].rate, 1)
    assert.equal(out["deepseek-v4-flash"].free, true) // structured free:true from the catalog
    assert.equal(out["claude-haiku-5.5"].api.id, "claude-haiku-5.5") // not the base model's
    assert.equal(out["solar-pro-4"].limit.context, 200_000) // CLI-real limit, not the base's
    assert.equal(out["solar-pro-4"].tool_call, true)
    assert.equal(out["particle"].attachment, true) // caps follow the model, not the base
    assert.equal(out["deepseek-v4-flash"].attachment, false) // even when the base has images
    assert.equal(out["claude-haiku-5.5"].attachment, false) // not in the caps table -> conservative
    assert.equal(out["particle"].cost.input, 0)
  })
  await withFetch([], async () => {
    const hooks = await FreePiPlugin({})
    const keep = { models: { a: { id: "a" } } }
    const out = await hooks.provider.models(keep, { auth: { type: "oauth", access: "jwt" } })
    assert.equal(out, keep.models)
  })
  const boom = mockFetch([])
  boom.calls = []
  await withFetch([["/client-version", () => { throw new Error("down") }]], async () => {
    const hooks = await FreePiPlugin({})
    const keep = { models: { a: { id: "a" } } }
    const out = await hooks.provider.models(keep, { auth: { type: "oauth", access: "jwt" } })
    assert.equal(out, keep.models)
  })
})

// Keep last: mutates the module-level client-version pin.
test("withUpstreamRetries: passes success and non-retryable errors through untouched", async () => {
  const ok = new Response("{}", { status: 200 })
  assert.equal(await withUpstreamRetries(async () => ok), ok)
  const auth = json({ error: "bad token" }, 401) // 401 is magpie's signal, never retried here
  assert.equal(await withUpstreamRetries(async () => auth), auth)
  const quota = json({ code: "insufficient_credits" }, 402) // real quota state -> host failover
  assert.equal(await withUpstreamRetries(async () => quota), quota)
  let throws = 0
  await assert.rejects(
    withUpstreamRetries(async () => {
      throws++
      throw new Error("down")
    }),
    /down/,
  )
  assert.equal(throws, 2) // one transport retry, then surface
})

test("withUpstreamRetries: concurrent_session retries in place, ads_required once, concurrent bounded", async () => {
  // session went stale upstream: first 409, then fine — no caller-visible error
  let sessionCalls = 0
  const recovered = await withUpstreamRetries(
    async () => (++sessionCalls === 1 ? json({ code: "concurrent_session" }, 409) : json({ ok: true })),
    { sleepImpl: noop },
  )
  assert.equal(recovered.status, 200)
  assert.equal(sessionCalls, 2)
  // ads gate disagreed: exactly one extra try, then the raw 403 goes back
  let adsCalls = 0
  const adsOut = await withUpstreamRetries(
    async () => (++adsCalls < 3 ? json({ code: "ads_required" }, 403) : json({ ok: true })),
    { sleepImpl: noop },
  )
  assert.equal(adsOut.status, 403) // never reached the would-be 200 on call 3
  assert.equal(adsCalls, 2)
  // same-account overlap: bounded retries then give up without hanging
  let concurrentCalls = 0
  const busy = await withUpstreamRetries(
    async () => (++concurrentCalls, json({ code: "concurrent" }, 429)),
    { sleepImpl: noop, attempts: 4 },
  )
  assert.equal(busy.status, 429)
  assert.equal(concurrentCalls, 4)
})

test("loader.fetch: transient upstream 409/429 codes recover inside one call", async () => {
  let n = 0
  await withFetch(
    [
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
      ["/v1/chat/completions", () => (++n === 1 ? json({ code: "concurrent_session" }, 409) : json({ ok: true }))],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(res.status, 200)
      assert.equal(n, 2)
    },
  )
})

// Keep last: mutates the module-level client-version pin.
test("calibrateClientVersion: numeric compare, garbage ignored, never downgrades", () => {
  assert.equal(calibrateClientVersion({ min: "0.10.0" }), "0.10.0")
  assert.equal(calibrateClientVersion({ latest: "0.6.15" }), "0.10.0")
  assert.equal(calibrateClientVersion({ min: "nope" }), "0.10.0") // NaN compares falsy: ignored
  assert.equal(calibrateClientVersion({ latest: "0.11.0-beta" }), "0.11.0-beta")
  assert.equal(getClientVersion(), "0.11.0-beta")
})

// --- prompt repair -----------------------------------------------------------

const C16_TASK =
  "对照 `资料包-交接说明.md` 与 `备注.md` 的全部硬约束，我把本地 `<C:/DDDD/Agent Work/Work work work/车垫子方案/零跑C16_电商图_加高侧围版/>` 重新逐项验收了一遍，结论如下：\n\n### 验收结果总览\n\n| 验收项 | 需求基线 | 实测结果 | 状态 |\n\n验收下，照片嵌到会话里"

const ENV_BLOCK =
  "# Environment\nYou have been invoked in the following environment: \n - Primary working directory: C:\DDDD\Agent Work\n - Platform: win32"

test("isNotice: nudges and reminder-only messages count, a request does not", () => {
  assert.equal(isNotice("The user hasn't heard from you in a while. As you continue, keep them updated."), true)
  assert.equal(isNotice("# Environment update\n - Primary working directory: C:\DDDD\Agent Work"), true)
  assert.equal(isNotice("<system-reminder>\nNote: something changed\n</system-reminder>"), true)
  assert.equal(isNotice("继续"), false)
  assert.equal(isNotice(C16_TASK), false)
})

test("reanchorMessages: restates the task when only nudges trail it", () => {
  const messages = [
    { role: "user", content: C16_TASK },
    { role: "user", content: ENV_BLOCK },
    { role: "assistant", content: "我先看看目录。" },
    { role: "tool", content: "total 12" },
    { role: "user", content: "The user hasn't heard from you in a while. As you continue, keep them updated." },
    { role: "user", content: "# Environment update\n - Primary working directory: C:\DDDD\Agent Work\车垫子方案 (was C:\DDDD\Agent Work)" },
  ]
  const { applied, messages: out } = reanchorMessages(messages)
  assert.equal(applied, true)
  assert.equal(out.length, messages.length)
  assert.equal(out.at(-1).role, "user")
  assert.ok(out.at(-1).content.includes("验收下，照片嵌到会话里"))
  // the original conversation is untouched
  assert.equal(out[0], messages[0])
  assert.equal(messages.length, 6)
})

test("reanchorMessages: a real last request is left alone", () => {
  const messages = [
    { role: "user", content: C16_TASK },
    { role: "assistant", content: "好的。" },
    { role: "user", content: "继续" },
  ]
  assert.equal(reanchorMessages(messages).applied, false)
})

test("reanchorMessages: nothing to restate when no earlier request exists", () => {
  const messages = [
    { role: "user", content: ENV_BLOCK },
    { role: "user", content: "The user hasn't heard from you in a while." },
  ]
  assert.equal(reanchorMessages(messages).applied, false)
})

test("reanchorMessages: injected context blocks are not mistaken for the task", () => {
  const messages = [
    { role: "user", content: "The following skills are available for use with the Skill tool:\n" + "x".repeat(400) },
    { role: "user", content: "Today's date is 2026-12-10." },
    { role: "user", content: "The user hasn't heard from you in a while." },
  ]
  assert.equal(reanchorMessages(messages).applied, false)
})

test("reanchorMessages: a long request keeps its head and its instruction", () => {
  const filler = "这是一段很长的中间内容，用来把消息撑长。".repeat(200)
  const task = "开头的要求：保持 6 座双头枕。" + filler + "最后的要求：验收下，照片嵌到会话里"
  const { applied, messages } = reanchorMessages([
    { role: "user", content: task },
    { role: "user", content: "The user hasn't heard from you in a while." },
  ])
  assert.equal(applied, true)
  const appended = messages.at(-1).content
  assert.ok(appended.length < 1300)
  assert.ok(appended.includes("开头的要求"))
  assert.ok(appended.includes("验收下，照片嵌到会话里"))
})

test("loader.fetch: repairs the malformed prompt before it reaches upstream", async () => {
  await withFetch([["/v1/chat/completions", () => json({ choices: [] })]], async (f) => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    const body = {
      model: "deepseek-v4.1-flash",
      messages: [
        { role: "user", content: C16_TASK },
        { role: "user", content: ENV_BLOCK },
        { role: "user", content: "The user hasn't heard from you in a while." },
      ],
    }
    await wrapped(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "999" },
      body: JSON.stringify(body),
    })
    const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
    const sent = JSON.parse(chat.init.body)
    assert.equal(sent.messages.length, 3)
    assert.ok(sent.messages.at(-1).content.includes("验收下，照片嵌到会话里"))
    assert.ok(sent.messages.at(-1).content.includes("The user hasn't heard from you"))
    assert.equal(chat.headers["content-length"], undefined)
  })
})

test("loader.fetch: reanchor=false forwards the body verbatim", async () => {
  await withFetch([["/v1/chat/completions", () => json({ choices: [] })]], async (f) => {
    const hooks = await FreePiPlugin({ magpie: { options: { reanchor: false } } })
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    const body = {
      model: "deepseek-v4.1-flash",
      messages: [
        { role: "user", content: C16_TASK },
        { role: "user", content: "The user hasn't heard from you in a while." },
      ],
    }
    await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: JSON.stringify(body) })
    const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
    assert.deepEqual(JSON.parse(chat.init.body), body)
  })
})

test("loader.fetch: repairs a request body handed over as bytes", async () => {
  await withFetch([["/v1/chat/completions", () => json({ choices: [] })]], async (f) => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    const body = {
      model: "deepseek-v4.1-flash",
      messages: [
        { role: "user", content: C16_TASK },
        { role: "user", content: "The user hasn't heard from you in a while." },
      ],
    }
    await wrapped(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(body)),
    })
    const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
    const sent = JSON.parse(chat.init.body)
    assert.equal(sent.messages.length, 2)
    assert.ok(sent.messages.at(-1).content.includes("验收下，照片嵌到会话里"))
  })
})

test("loader.fetch: repairs a request body handed over as a stream", async () => {
  await withFetch([["/v1/chat/completions", () => json({ choices: [] })]], async (f) => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    const body = {
      model: "deepseek-v4.1-flash",
      messages: [
        { role: "user", content: C16_TASK },
        { role: "user", content: "The user hasn't heard from you in a while." },
      ],
    }
    const bytes = new TextEncoder().encode(JSON.stringify(body))
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 20))
        controller.enqueue(bytes.slice(20))
        controller.close()
      },
    })
    await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: stream })
    const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
    const sent = JSON.parse(chat.init.body)
    assert.equal(sent.messages.length, 2)
    assert.ok(sent.messages.at(-1).content.includes("验收下，照片嵌到会话里"))
  })
})

test("loader.fetch: repairs a body that only exists on the Request object", async () => {
  await withFetch([["api.freepi.ai/v1/chat/completions", () => json({ choices: [] })]], async (f) => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    const body = {
      model: "deepseek-v4.1-flash",
      messages: [
        { role: "user", content: C16_TASK },
        { role: "user", content: "The user hasn't heard from you in a while." },
      ],
    }
    const req = new Request("https://api.freepi.ai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    await wrapped(req, { method: "POST" })
    const chat = [...f.calls].reverse().find((c) => typeof c.init.body === "string" && c.init.body.includes('"messages"'))
    assert.ok(chat, "no chat call reached the transport")
    const sent = JSON.parse(chat.init.body)
    assert.equal(sent.messages.length, 2)
    assert.ok(sent.messages.at(-1).content.includes("验收下，照片嵌到会话里"))
  })
})
