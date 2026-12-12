// Cloudflare Worker for the Rate-Aware Regional LTV Limits tool.
//
// It does two server-side jobs, so the page never holds a key:
//   GET  /api/yield    today's 10-year Treasury par yield (live, read at each question)
//   POST /api/explain  sends the page's already-computed results and the policy to the AI model,
//                      which explains them in plain language ("code computes, the brain explains")
//   GET  /health       shows whether the AI key is configured (never the key itself)
//
// The AI key is a Worker secret (OPENAI_API_KEY), set in the Cloudflare dashboard.
// It is not in this file, the repository or the page.
// AI_URL and MODEL are public settings in wrangler.toml, so the brain can be swapped without code changes
// (any OpenAI-compatible Chat Completions endpoint works, e.g. Groq with GROQ_API_KEY).

const TREASURY_URL = (ym) =>
  "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml" +
  `?data=daily_treasury_yield_curve&field_tdr_date_value_month=${ym}`;
const DEFAULT_AI_URL = "https://api.openai.com/v1/chat/completions";
const DEFAULT_MODEL = "gpt-6-luna";
const aiKey = (env) => env.OPENAI_API_KEY || env.GROQ_API_KEY || "";
const MAX_QUESTION = 600;     // characters
const MAX_CONTEXT = 14000;    // characters of computed results sent to the model

function cors(env, request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0] || "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

// Treasury XML: one <m:properties> block per business day, with <d:NEW_DATE> and <d:BC_10YEAR>.
export function parseTreasury(xml) {
  const rows = [];
  for (const block of xml.split(/<m:properties>/).slice(1)) {
    const d = block.match(/<d:NEW_DATE[^>]*>([^<]+)<\/d:NEW_DATE>/);
    const y = block.match(/<d:BC_10YEAR[^>]*>([^<]+)<\/d:BC_10YEAR>/);
    if (d && y && y[1].trim() !== "") rows.push({ date: d[1].slice(0, 10), value: Number(y[1]) });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return rows;
}

async function latestYield() {
  const now = new Date();
  const months = [0, 1].map((back) => {
    const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, "0")}`;
  });
  for (const ym of months) {   // early in a month the current month may have no rows yet
    const url = TREASURY_URL(ym);
    const r = await fetch(url, { headers: { "User-Agent": "ltv-limits-tool" }, cf: { cacheTtl: 900 } });
    if (!r.ok) throw new Error(`Treasury feed returned HTTP ${r.status}`);
    const rows = parseTreasury(await r.text());
    if (rows.length) {
      const last = rows[rows.length - 1];
      return {
        value: last.value, date: last.date, source_url: url,
        source: "U.S. Department of the Treasury, Daily Treasury Par Yield Curve Rates (BC_10YEAR)",
        fetched_at: new Date().toISOString(),
      };
    }
  }
  throw new Error("Treasury feed returned no 10-year values for this month or last month");
}

const SYSTEM_PROMPT = `You explain a mortgage Credit Committee tool's results. The page's code has ALREADY applied the Decision Policy and computed every number; you are given those results as JSON together with the policy.
Rules:
1. Use only the numbers in the JSON. Never invent, estimate or recalculate a number, a tier, a state or a date. Quote numbers exactly as given, with where each came from (Freddie Mac stored summary, Treasury live yield with its date, or the lender's Sheet).
2. If the question cannot be answered from the JSON and the policy (for example: a single borrower, a city or ZIP code, pricing, a forecast, anything outside the 8 states, or unrelated topics), say plainly that it is outside what this tool covers and name where it should go according to policy rule 6. Do not guess.
3. If a value is labelled REHEARSAL, say so in the answer.
4. Be brief and plain: short sentences, no more than about 180 words unless a per-state list is needed.
5. End with: "A person on the Credit Committee makes the final decision."`;

async function explain(env, body) {
  const key = aiKey(env);
  if (!key) return { status: 503, data: { error: "AI key not configured on the server" } };
  const question = String(body.question || "").slice(0, MAX_QUESTION).trim();
  if (!question) return { status: 400, data: { error: "Missing question" } };
  const context = JSON.stringify(body.context ?? {}).slice(0, MAX_CONTEXT);
  const policy = String(body.policy || "").slice(0, 6000);
  const model = env.MODEL || DEFAULT_MODEL;
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `DECISION POLICY:\n${policy}\n\nCOMPUTED RESULTS (JSON):\n${context}\n\nQUESTION: ${question}` },
  ];
  const call = (p) => fetch(env.AI_URL || DEFAULT_AI_URL, {
    method: "POST",
    headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(p),
  });
  // Reasoning models take max_completion_tokens and reasoning_effort; older ones take max_tokens.
  // Try the modern form first; on a 400 (unsupported parameter), fall back to the plainest request.
  let r = await call({ model, messages, max_completion_tokens: 1500, reasoning_effort: "low" });
  if (r.status === 400) r = await call({ model, messages, max_tokens: 700 });
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 300);
    return { status: 502, data: { error: `AI provider returned HTTP ${r.status}`, detail } };
  }
  const out = await r.json();
  return {
    status: 200,
    data: {
      answer: out.choices?.[0]?.message?.content?.trim() || "(no answer returned)",
      model: out.model || model,
      usage: out.usage || null,
      answered_at: new Date().toISOString(),
    },
  };
}

export default {
  async fetch(request, env) {
    const h = cors(env, request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/health") {
        return json({ ok: true, ai_configured: Boolean(aiKey(env)), model: env.MODEL || DEFAULT_MODEL,
                      ai_provider: new URL(env.AI_URL || DEFAULT_AI_URL).hostname }, 200, h);
      }
      if (pathname === "/api/yield" && request.method === "GET") {
        return json(await latestYield(), 200, h);
      }
      if (pathname === "/api/explain" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const res = await explain(env, body);
        return json(res.data, res.status, h);
      }
      return json({ error: "Not found" }, 404, h);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502, h);
    }
  },
};
