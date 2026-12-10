// ZCode's harness puts every piece of context in `user` messages: the task, then
// the environment, the tool/agent/skill listings, AGENTS.md, the date — and
// mid-turn it nudges with plain notices ("The user hasn't heard from you in a
// while", "# Environment update"). A relay that forwards that verbatim can leave
// the model with a stack of user-role blocks whose newest entry says nothing
// about the task; some upstream models then answer "no task yet" and the turn is
// wasted (observed 2026-12-10 on deepseek-v41-flash-1017).
//
// When the newest user message is one of those notices, restate the tail of the
// most recent real request as a new user message, so the task is once again the
// last thing the model reads. Normal turns are left bit-for-bit untouched.

const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g

// Mid-turn nudges the harness injects as user text; they carry no request.
const NOTICE_STARTS = [
  "the user hasn't heard from you",
  "the user has not heard from you",
  "# environment update",
]

// Context blocks that are also `user` messages but are not requests either.
const INJECTED_STARTS = [
  "# environment",
  "you are powered by the model named",
  "the following deferred tools are available",
  "available agent types for the agent tool",
  "the following skills are available",
  "codebase and user instructions are shown below",
  "tools are executed in a user-selected permission mode",
  "today's date is",
]

export const CONTINUE_MARKER =
  "（继续上一轮的任务：下面是原话，请接着做，不要再说没有收到任务）\n"

const HEAD = 300
const TAIL = 700
const SHORT = 1200
const MIN_TASK = 24

const stripReminders = (text) => text.replace(REMINDER_RE, "").trim()
const startsWithAny = (s, list) => list.some((p) => s.startsWith(p))

export function textOf(message) {
  const c = message?.content
  if (typeof c === "string") return c
  if (Array.isArray(c))
    return c.map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).join("")
  return ""
}

export function isNotice(text) {
  const t = stripReminders(String(text ?? "")).toLowerCase()
  if (!t) return true // nothing but reminders
  return startsWithAny(t, NOTICE_STARTS)
}

export function isInjected(text) {
  const t = stripReminders(String(text ?? "")).toLowerCase()
  if (!t) return true
  return startsWithAny(t, INJECTED_STARTS) || startsWithAny(t, NOTICE_STARTS)
}

// Keep the end of a long request: the instruction usually sits there. The head
// stays too, so a request that opens with its constraints is not reduced to it.
function restatement(text) {
  const t = text.trim()
  if (t.length <= SHORT) return t
  return `${t.slice(0, HEAD)}\n……\n${t.slice(-TAIL)}`
}

export function reanchorMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return { applied: false, messages }
  let last = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      last = i
      break
    }
  }
  if (last < 0 || !isNotice(textOf(messages[last]))) return { applied: false, messages }
  let task = null
  for (let i = last - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== "user") continue
    const t = textOf(m).trim()
    if (t.length < MIN_TASK || isInjected(t)) continue
    task = t
    break
  }
  if (!task) return { applied: false, messages }
  // Replace, never append: some hosts rebuild the upstream request from the
  // message list they started with, so an extra message would be dropped before
  // it was ever sent. Keeping the count means the new text always goes out.
  const lastMessage = messages[last]
  const notice = textOf(lastMessage).trim()
  const out = messages.slice()
  out[last] = {
    ...lastMessage,
    content: `${notice}\n\n${CONTINUE_MARKER}${restatement(task)}`,
  }
  return { applied: true, messages: out }
}

export function reanchorBody(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return { applied: false, body }
  const { applied, messages } = reanchorMessages(body.messages)
  return applied ? { applied: true, body: { ...body, messages } } : { applied: false, body }
}
