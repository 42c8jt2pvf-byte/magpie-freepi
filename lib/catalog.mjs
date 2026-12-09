// Model catalog: /client-version parsing plus a static fallback for when the
// upstream catalog is unreachable, so magpie always has a usable model list.

// Ids observed live on GET /client-version (anonymous), 2026-11-10 — currently
// available ones only (unavailable entries are filtered out at parse time too).
export const FALLBACK_MODEL_IDS = [
  "particle", "deepseek-v4.1-flash", "glm-5.3-flash", "deepseek-v4-flash",
  "abliterated-large-flash", "abliterated-large-v2",
  "deepseek-v4.1-flash-1017-ultrafast", "deepseek-v4.1-flash-abliterated",
  "deepseek-v4-pro", "gemma-4-uncensored", "glm-4.7-flash-heretic", "kimi-k3.1-pro",
  "mimo-v2.6-flash", "qwen3.5-35b-darkbloom", "qwen3.6-plus-uncensored",
  "solar-pro-4", "uncensored-1.2",
]

// Per-model context/output limits. The free-pi CLI itself configures every
// model at 200K context / 32K output (its CONTEXT_WINDOW / MAX_OUTPUT_TOKENS —
// cross-checked with baijiu666/magpie-FreePI and lizimu0's live measurements);
// the 1M-class numbers on models.dev are the underlying models' raw windows,
// not what free-pi's relay actually accepts. Overshooting gets a silent
// context_ceiling / truncation, so we follow the CLI's real config.
export const MODEL_LIMITS = {
  default: { context: 200_000, output: 32_768 },
  "gpt-oss-120b-speed": { context: 32_768, output: 32_768 },
}

// Capability flags per model id, curated from each entry's upstream spec (the
// catalogue's stats_id points at the matching OpenRouter entry) and verified
// live against the gateway (2026-11-10, cross-checked with wawaTuna/magpie-free-pi):
// reasoning_effort is honoured on effort-capable models, image_url parts work on
// the vision models, and deepseek-v4-flash rejects image parts (HTTP 400).
// Unknown ids stay conservative: text only, no reasoning control, no variants.
export const MODEL_CAPS = {
  "deepseek-v4.1-flash": { reasoning: true, effort: true, image: true },
  "deepseek-v4.1-flash-1017-ultrafast": { reasoning: true, effort: true, image: true },
  "glm-5.3-flash": { reasoning: true, effort: true, image: true },
  "deepseek-v4-flash": { reasoning: true, effort: true, image: false },
  "deepseek-v4-pro": { reasoning: true, effort: true, image: false },
  "kimi-k3.1-pro": { reasoning: true, effort: true, image: true },
  "mimo-v2.6-flash": { reasoning: true, effort: false, image: true },
  "particle": { reasoning: true, effort: true, image: true },
  "solar-pro-4": { reasoning: true, effort: true, image: false },
  "solar-pro4": { reasoning: true, effort: true, image: false }, // upstream has used both spellings
}

// Catalog entry shape (observed 2026-11-28): { id, name, display_name?, free?,
// access?, usage_x? (string number, null on free models), note?, section?
// ("defense" for the uncensored group), stats_id?, unavailable? }. The
// structured fields are read first; the name-text regex stays as a fallback
// for older catalog shapes.
export function parseCatalog(body) {
  const list = Array.isArray(body?.models) ? body.models : []
  const out = []
  for (const m of list) {
    if (!m || typeof m.id !== "string" || !m.id) continue
    if (m.unavailable) continue
    const raw = typeof m.name === "string" && m.name ? m.name : m.id
    let rate = m.usage_x != null && String(m.usage_x).trim() !== "" ? String(m.usage_x).trim() : null
    if (rate == null) {
      const fromName = /~?(\d+(?:\.\d+)?)x\s*usage/.exec(raw)
      rate = fromName ? fromName[1] : null
    }
    const free = m.free === true || raw.includes("Free Unlimited")
    out.push({
      id: m.id,
      name: m.display_name || raw.split(" · ")[0] || m.id,
      rate,
      free,
      ...(m.section ? { section: m.section } : {}),
    })
  }
  return out
}
