// magpie-freepi — free-pi (api.freepi.ai) provider plugin for magpie.
// Direct upstream relay: GitHub device-flow login, ad-impression gate, live catalog.
// The only exports are the plugin and _internal (for tests); magpie calls every
// exported function as a plugin, so helpers must stay in lib/.

import {
  BASE,
  authHeaders,
  getOrCreateSessionId,
  postJson,
  getJson,
  reportImpression,
  startDeviceFlow,
  pollForToken,
  calibrateClientVersion,
} from "./lib/upstream.mjs"
import { FALLBACK_MODEL_IDS, MODEL_LIMITS, MODEL_CAPS, parseCatalog } from "./lib/catalog.mjs"
import { withUpstreamRetries } from "./lib/retry.mjs"
import { reanchorBody } from "./lib/prompt.mjs"

const PROVIDER = "freepi"

// The host hands us the request body as a string, raw bytes, or a stream; all
// three are JSON here. Anything else is left alone.
async function bodyText(body) {
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader()
    const chunks = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) chunks.push(value)
    }
    const size = chunks.reduce((n, c) => n + c.length, 0)
    const all = new Uint8Array(size)
    let at = 0
    for (const c of chunks) {
      all.set(c, at)
      at += c.length
    }
    return new TextDecoder().decode(all)
  }
  return null
}

// Agent hosts stack context and mid-turn nudges into `user` messages; when the
// newest one is a nudge, the upstream model can answer "no task given" and the
// turn is wasted. Restate the last real request in that message so the task is
// the last thing the model reads. The body is only rewritten when that shape is
// detected. The host may pass the body in init, or as a Request to clone.
async function repairRequest(req, init, enabled) {
  if (!enabled) return null
  let raw = await bodyText(init?.body)
  if (raw == null && req && typeof req === "object" && typeof req.clone === "function") {
    try {
      raw = await bodyText(req.clone().body)
    } catch {
      raw = null
    }
  }
  if (!raw) return null
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  const out = reanchorBody(body)
  return out.applied ? JSON.stringify(out.body) : null
}

// Catalog entries carry no limits; every model follows the CLI's real config
// (200K context / 32K output) except the small-window outlier.
const DEFAULT_LIMIT = { context: 200_000, output: 32_768 }
const limitFor = (id) => MODEL_LIMITS[id] ?? DEFAULT_LIMIT

// magpie reads the top-level reasoning/attachment/modalities fields of a model
// entry (a capabilities object alone is ignored), so both shapes are emitted.
// variants drive the reasoning-strength picker via reasoning_effort, which the
// upstream honours on effort-capable models. cost 0: daily credits are free-pi's
// meter, not the user's money.
const capsFields = (id) => {
  const caps = MODEL_CAPS[id] ?? { reasoning: false, effort: false, image: false }
  return {
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    reasoning: caps.reasoning,
    attachment: caps.image,
    modalities: { input: caps.image ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      reasoning: caps.reasoning,
      toolcall: true,
      attachment: caps.image,
      input: { text: true, ...(caps.image ? { image: true } : {}) },
    },
    ...(caps.effort
      ? {
          variants: {
            low: { reasoningEffort: "low" },
            medium: { reasoningEffort: "medium" },
            high: { reasoningEffort: "high" },
          },
        }
      : {}),
  }
}

function modelMeta(id, name, { rate, free } = {}) {
  const meta = { name: name || id, limit: limitFor(id), tool_call: true, ...capsFields(id) }
  if (rate != null) meta.rate = Number(rate)
  if (free) meta.free = true
  return meta
}

function staticModels() {
  return Object.fromEntries(FALLBACK_MODEL_IDS.map((id) => [id, modelMeta(id, id)]))
}

// GET /me carries the daily meter (Phase-0 credits first, USD fallback); both reset
// at UTC midnight (refill_at). Returns a magpie usage window, or null when absent.
function dailyWindow(me) {
  let amount, limit, unit
  if (typeof me?.allowance_credits === "number" && typeof me?.remaining_credits_today === "number") {
    limit = me.allowance_credits
    amount = limit - me.remaining_credits_today
    unit = "credits"
  } else if (
    typeof me?.cap_usd_today === "number" &&
    typeof me?.remaining_usd_today === "number" &&
    me.cap_usd_today > 0
  ) {
    limit = me.cap_usd_today
    amount = limit - me.remaining_usd_today
    unit = "USD"
  } else {
    return null
  }
  if (!(limit > 0)) return null
  const r = (v) => Math.round(v * 100) / 100
  return {
    name: "每日额度",
    used: Math.max(0, Math.round((amount / limit) * 100)),
    resetsAt: me.refill_at,
    display: `${r(amount)} / ${r(limit)} ${unit}`,
    amount: r(amount),
    limit: r(limit),
    unit,
  }
}

export const FreePiPlugin = async (input) => {
  const opts = () => input?.magpie?.options ?? input?.magpie?.option ?? {}
  // One stable per-install lease (persisted by getOrCreateSessionId) shared by
  // every header injection point in this plugin instance.
  const sessionId = getOrCreateSessionId()
  let adCount = 0 // banner impressions reported by this host process

  // The upstream forces clients whose x-client-version is below /client-version.min
  // to update. Re-check on startup and every 12h so the pinned version never goes
  // stale; authHeaders read the module-level pin on every request, so a bump takes
  // effect immediately. Anonymous call, failures swallowed, timer never holds the host.
  const watchVersion = async () => {
    try {
      const r = await getJson(`${BASE}/client-version`)
      if (r.status === 200 && r.body) calibrateClientVersion(r.body)
    } catch {}
  }
  watchVersion()
  const versionTimer = setInterval(watchVersion, 12 * 3600 * 1000)
  versionTimer.unref?.()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "FreePi",
        npm: "@ai-sdk/openai-compatible", // chat completions, passed through verbatim
        api: `${BASE}/v1`,
        models: staticModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "oauth",
          label: "GitHub 设备码登录",
          async authorize(_inputs, { signal } = {}) {
            let flow
            try {
              flow = await startDeviceFlow({ signal })
            } catch (e) {
              return { type: "failed", error: `无法连接 free-pi：${e.message}` }
            }
            if (flow.consentError)
              return { type: "failed", error: `free-pi 未记录 consent（${flow.consentError}），请重试登录` }
            // GitHub accepts ?user_code= on its device page, so the code is filled in
            // when the browser opens — no copy/paste needed; the instructions keep it
            // as a fallback for when the prefill does not survive the redirect.
            const join = flow.device.verification_uri.includes("?") ? "&" : "?"
            return {
              url: `${flow.device.verification_uri}${join}user_code=${encodeURIComponent(flow.device.user_code)}`,
              instructions: `浏览器已打开 GitHub 授权页（代码已预填 ${flow.device.user_code}）；若页面为空请手动输入该代码`,
              method: "auto",
              async callback(_code, { signal } = {}) {
                const r = await pollForToken(flow.device.session_id, {
                  signal,
                  initialIntervalMs: (flow.device.interval || 5) * 1000,
                })
                if (r.type !== "success") return r
                let accountId
                try {
                  const me = await getJson(`${BASE}/me`, authHeaders(r.token, sessionId))
                  if (me.status === 200) accountId = me.body?.handle ?? me.body?.user_id
                } catch {}
                // magpie persists an oauth result only when it carries refresh
                // (same shape the community copilot plugin uses); the free-pi JWT
                // is a long-lived credential with no separate refresh token, so
                // it fills both slots and expires: 0 disables renewal attempts.
                return { type: "success", refresh: r.token, access: r.token, expires: 0, accountId }
              },
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        const token = auth?.type === "oauth" ? auth.access : null
        // options.direct: bypass magpie's proxy chain (default is to ride it).
        const doFetch = opts().direct ? (url, init) => fetch(url, { ...init, proxy: false }) : fetch
        return {
          baseURL: `${BASE}/v1`,
          async fetch(req, init) {
            const headers = new Headers(init?.headers)
            for (const [k, v] of Object.entries(authHeaders(token, sessionId))) headers.set(k, v)
            const reanchorOn = opts().reanchor !== false && process.env.MAGPIE_FREEPI_REANCHOR !== "0"
            const repaired = await repairRequest(req, init, reanchorOn)
            if (repaired) headers.delete("content-length") // body length changed
            const send = () => {
              // Ad gate: the upstream 403s completions (ads_required) unless banner
              // impressions are reported. Fire-and-forget so an ads hiccup never
              // delays or breaks a request; anonymous requests skip it entirely.
              if (token) {
                reportImpression(token, { fetchImpl: doFetch, sessionId })
                  .then((n) => {
                    adCount += n
                  })
                  .catch(() => {})
              }
              return doFetch(req, { ...init, headers, ...(repaired ? { body: repaired } : {}) })
            }
            // Retry what recovers by itself (upstream hiccup, transient lane
            // states); magpie still sees genuine errors for its own failover.
            const res = await withUpstreamRetries(send)
            // Forced-update gate: the server 426s every model when our pinned
            // x-client-version is below its min (all models die at once, before
            // routing). Translate it so the host/user sees the cause, and retry
            // the version watcher immediately in case only the stale pin missed it.
            if (res.status === 426) {
              watchVersion().catch(() => {})
              return new Response(
                JSON.stringify({
                  error: {
                    message:
                      "free-pi 要求更新的客户端版本（插件将自动校准；若持续出现请更新本插件）。上游响应：" +
                      (await res.text().catch(() => "")),
                    type: "free_pi_error",
                    code: "upgrade_required",
                  },
                }),
                { status: 503, headers: { "content-type": "application/json" } },
              )
            }
            return res
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const windows = []
        if (opts().adCount !== false && adCount > 0)
          windows.push({ name: "广告展示", display: `本次运行已上报 ${adCount} 条`, aside: true })
        try {
          const me = await getJson(`${BASE}/me`, authHeaders(auth?.access, sessionId))
          if (me.status === 200) {
            const b = me.body ?? {}
            const w = dailyWindow(b)
            if (w) windows.push(w)
            if (b.lane && b.lane !== "standard")
              windows.push({ name: "车道", display: b.lane === "wait" ? "排队等待中" : "慢车道", aside: true })
            return { plan: "Free", user: b.handle ?? b.user_id, windows }
          }
          if (me.status === 401) return { plan: "Free", error: "登录已失效，请重新登录", windows }
        } catch {}
        return { plan: "Free", windows }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const token = auth?.type === "oauth" ? auth.access : null
        let r
        try {
          r = await getJson(`${BASE}/client-version`, authHeaders(token, sessionId))
        } catch {
          return provider.models
        }
        if (r.status !== 200 || !r.body) return provider.models
        calibrateClientVersion(r.body) // stay ahead of the forced-update gate
        const list = parseCatalog(r.body)
        if (!list.length) return provider.models
        const base = provider.models?.[FALLBACK_MODEL_IDS[0]] ?? Object.values(provider.models ?? {})[0]
        const out = {}
        for (const m of list) {
          out[m.id] = base
            ? {
                ...base,
                id: m.id,
                name: m.name,
                limit: limitFor(m.id),
                ...capsFields(m.id), // per-model caps, not the base model's
                // magpie-built models carry api.id from the entry we spread; re-point it
                ...(base.api ? { api: { ...base.api, id: m.id } } : {}),
                ...(m.rate != null ? { rate: Number(m.rate) } : {}),
                ...(m.free ? { free: true } : {}),
              }
            : modelMeta(m.id, m.name, m)
        }
        return out
      },
    },
  }
}

export const _internal = { staticModels, modelMeta, dailyWindow }
