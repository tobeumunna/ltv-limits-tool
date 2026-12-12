// Rate-Aware Regional LTV Limits: the tool page.
// Code computes (this file applies the Decision Policy to every Sheet row); the brain explains
// (the Worker sends the computed results to the AI model). No key is in this file.

const CONFIG = {
  WORKER: "https://ltv-limits-worker.umunna-tobe.workers.dev",
  // CSV export link of the live Google Sheet (link sharing must stay Viewer, not Editor). If blank, the page reads sheet_demo.csv
  // (a temporary copy, clearly labelled on the page).
  SHEET_CSV_URL: "https://docs.google.com/spreadsheets/d/1i_4f2CiXhqIgOh9Ow6mEkDOqa2_y2vevxhNkygPYU7s/export?format=csv&gid=576684385",
  SHEET_FALLBACK: "sheet_demo.csv",
  SUMMARY: "summary.json",
  DEFAULT_ALLOWANCE_PCT: 2.5,   // policy rule 5.1
  TERM_MONTHS: 360,             // policy rule 3.2: 30-year fixed
};

const POLICY = `Decision Policy: Regional maximum LTV for new purchase mortgages
1. Who decides: the Credit Committee (chair: Chief Risk Officer), monthly meeting, first Tuesday. The tool recommends; a person makes every final decision. A limit moves at most one tier (5 points) per meeting.
2. Numbers: each state's 24-month serious-default rate for high-LTV (>90%) purchase loans, Freddie Mac sample vintages 1999-2024 (forbearance-only delinquency excluded). Thresholds = percentiles across states with >=300 high-LTV loans. Base tier: rate <= P50 -> 95% (Standard); P50 < rate <= P75 -> 90% (Watch); rate > P75 -> 85% (Restricted). Loosen: if the state's recent (2015+) rate <= P50 and its trend since 2010 is flat or falling, one tier looser (max 95%).
3. Live source: today's estimated mortgage rate = today's 10-year Treasury yield + historical median spread. Stressed DTI = state's median high-LTV DTI x (payment at today's rate / payment at the state's median recent rate), 30-year fixed. If stressed DTI >= the DTI threshold (the first DTI band whose default rate is at least 2x the <=36 band), one tier tighter (min 85%). If the yield is unavailable or older than 3 business days: Hold, live data unavailable.
4. Rehearsal and notes: rehearsal_yield_pct replaces the live yield for that row only (labelled REHEARSAL). rehearsal_allowance_pct replaces the allowance percentage for the run (labelled REHEARSAL). Note "freeze": hold the current limit whatever the rules say. Note "review": give the recommendation but flag it for committee discussion. Any other note is shown, not applied.
5. Limited resource: loans above 90% LTV may not exceed 2.5% of total planned monthly purchase volume. Only states recommended at 95% may use it. Shared in order of lowest high-LTV default rate first, each up to its request; tie-break: larger planned volume, then alphabetical.
6. Not covered: individual borrowers or loans -> Underwriting; areas smaller than a state -> not done (fair lending), ask Compliance; pricing, refinances, ARMs, mortgage insurance -> Pricing Committee / Product; anything the stored summary cannot answer -> the tool says so.`;

const TIERS = [85, 90, 95];
const TIER_NAME = { 95: "Standard", 90: "Watch", 85: "Restricted" };
const looser = (t) => Math.min(95, t + 5);
const tighter = (t) => Math.max(85, t - 5);
const $ = (id) => document.getElementById(id);
const fmt = (x, d = 2) => (x === null || x === undefined || Number.isNaN(x) ? "n/a" : Number(x).toFixed(d));
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

let SUMMARY = null;
let LAST = null;   // last computed run, sent to the AI

// ---------------------------------------------------------------- data loading
function parseCSV(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell); if (row.some((v) => v.trim() !== "")) rows.push(row);
  const head = rows.shift().map((h) => h.trim().toLowerCase());
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? "").trim()])));
}

// A dropped connection or a busy server should not stop the committee: try three times, then report the error.
async function getLive(url) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (r.status < 500 || i === 3) return r;
    } catch (e) { if (i === 3) throw e; }
    await new Promise((ok) => setTimeout(ok, 700 * i));
  }
}

async function loadSheet() {
  const live = Boolean(CONFIG.SHEET_CSV_URL);
  const url = live ? CONFIG.SHEET_CSV_URL + (CONFIG.SHEET_CSV_URL.includes("?") ? "&" : "?") + "t=" + Date.now()
                   : CONFIG.SHEET_FALLBACK + "?t=" + Date.now();
  const r = await getLive(url);
  if (!r.ok) throw new Error(`Sheet returned HTTP ${r.status}`);
  return { rows: parseCSV(await r.text()), live, url: live ? CONFIG.SHEET_CSV_URL : CONFIG.SHEET_FALLBACK,
           fetched_at: new Date().toISOString() };
}

async function loadYield() {
  try {
    const r = await getLive(CONFIG.WORKER + "/api/yield");
    const d = await r.json();
    if (!r.ok || typeof d.value !== "number") throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  } catch (e) { return { error: String(e.message || e) }; }
}

// business days between a YYYY-MM-DD date and today
function businessDaysSince(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z"), now = new Date(); let n = 0;
  for (let t = new Date(d); t < now; t.setUTCDate(t.getUTCDate() + 1)) {
    const wd = t.getUTCDay(); if (t > d && wd !== 0 && wd !== 6) n++;
  }
  return n;
}

// ---------------------------------------------------------------- the policy, in code
const pmt = (ratePct) => { const r = ratePct / 1200; return r / (1 - Math.pow(1 + r, -CONFIG.TERM_MONTHS)); };

function flipYield(s, nat) {   // 10y yield at which stressed DTI equals the threshold (rule 3.3)
  const target = (nat.dti_threshold / s.median_dti_hiltv_recent) * pmt(s.median_rate_hiltv_recent);
  let lo = 0.01, hi = 25;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; (pmt(m) < target ? (lo = m) : (hi = m)); }
  return (lo + hi) / 2 - nat.spread_median_recent_pp;
}

function evaluate(sheet, y) {
  const nat = SUMMARY.national, P = nat.tier_percentiles_hiltv_rate_pct;
  const p50 = P["50"], p75 = P["75"];
  const yieldOk = !y.error && businessDaysSince(y.date) <= 3;
  const rehearsalAllow = sheet.rows.map((r) => parseFloat(r.rehearsal_allowance_pct)).find((v) => !Number.isNaN(v));
  const allowPct = rehearsalAllow ?? CONFIG.DEFAULT_ALLOWANCE_PCT;

  const rows = sheet.rows.map((row) => {
    const st = (row.state || "").toUpperCase();
    const s = SUMMARY.states[st];
    const out = { state: st, state_name: row.state_name, notes: row.notes || "", steps: [], flags: [],
                  current: Number(row.current_max_ltv), planned: Number(row.planned_volume_musd) || 0,
                  requested: Number(row.requested_hiltv_musd) || 0 };
    if (!s || !s.in_thresholds) {
      out.recommended = null; out.action = "Out of scope";
      out.steps.push(`${st} is not in the stored summary with enough high-LTV loans (policy 6.4).`);
      return out;
    }
    // Rule 2: base tier from history
    const rate = s.hiltv_default_rate_pct;
    let tier = rate <= p50 ? 95 : rate <= p75 ? 90 : 85;
    out.hist_rate = rate; out.hiltv_loans = s.hiltv_loans;
    out.steps.push(`Rule 2.3: high-LTV 24-month default rate ${fmt(rate)}% (${s.hiltv_loans.toLocaleString()} loans, Freddie Mac 1999-2024) vs P50 ${fmt(p50)}% / P75 ${fmt(p75)}% → base tier ${tier}% (${TIER_NAME[tier]}).`);
    out.base = tier;
    // Rule 2.4: loosen path
    const rec = s.hiltv_default_rate_recent_pct, trend = s.trend_pp_per_year;
    if (rec !== null && rec <= p50 && trend !== null && trend <= 0) {
      tier = looser(tier); out.steps.push(`Rule 2.4: recent (2015+) rate ${fmt(rec)}% ≤ P50 and trend ${fmt(trend, 3)} pp/yr ≤ 0 → loosen one tier to ${tier}%.`);
    } else {
      out.steps.push(`Rule 2.4: no loosening (recent 2015+ rate ${fmt(rec)}% vs P50 ${fmt(p50)}%; trend since 2010 ${trend > 0 ? "+" : ""}${fmt(trend, 3)} pp/yr).`);
    }
    // Rule 3: live rate stress (rehearsal_yield_pct overrides the live yield for this row)
    const reh = parseFloat(row.rehearsal_yield_pct);
    const useReh = !Number.isNaN(reh);
    if (!useReh && !yieldOk) {
      out.recommended = out.current; out.action = "Hold, live data unavailable";
      out.steps.push(`Rule 3.4: live 10-year yield unavailable or older than 3 business days → Hold at ${out.current}%.`);
      return out;
    }
    const y10 = useReh ? reh : y.value;
    out.yield_used = y10; out.yield_label = useReh ? "REHEARSAL" : `Treasury, ${y.date}`;
    if (useReh) out.flags.push("REHEARSAL yield");
    const mRate = y10 + nat.spread_median_recent_pp;
    const ratio = pmt(mRate) / pmt(s.median_rate_hiltv_recent);
    const sdti = s.median_dti_hiltv_recent * ratio;
    out.mortgage_rate = mRate; out.stressed_dti = sdti;
    out.steps.push(`Rule 3.1: est. mortgage rate = 10y ${fmt(y10)}% (${out.yield_label}) + spread ${fmt(nat.spread_median_recent_pp, 3)} pp = ${fmt(mRate)}%.`);
    out.steps.push(`Rule 3.2: stressed DTI = median DTI ${fmt(s.median_dti_hiltv_recent, 0)} × payment ratio ${fmt(ratio, 3)} (today ${fmt(mRate)}% vs state median ${fmt(s.median_rate_hiltv_recent, 3)}%) = ${fmt(sdti, 1)}.`);
    out.flip_yield = flipYield(s, nat);
    out.yield_matters = tighter(tier) !== tier;   // at the 85% floor the live rate cannot change the tier
    if (sdti >= nat.dti_threshold) {
      const t2 = tighter(tier);
      out.steps.push(`Rule 3.3: stressed DTI ${fmt(sdti, 1)} ≥ ${nat.dti_threshold} (first DTI band where defaults are 2× the ≤36 band) → one tier tighter: ${tier}% → ${t2}%${t2 === tier ? " (already at the 85% floor)" : ""}.`);
      tier = t2;
    } else {
      out.steps.push(`Rule 3.3: stressed DTI ${fmt(sdti, 1)} < ${nat.dti_threshold} → no tightening.`);
    }
    out.steps.push(out.yield_matters
      ? `Reversing condition: rule 3.3 tightens ${st} only while the 10-year yield is ≥ ${fmt(out.flip_yield)}%.`
      : `Reversing condition: ${st} is at 85% on its default history alone, so a lower yield would not change it; only a lower default rate in a data refresh would.`);
    out.rule_tier = tier;
    // Rule 1.3: at most one tier per meeting
    let rec2 = tier;
    if (TIERS.includes(out.current)) {
      if (tier > out.current + 5) rec2 = out.current + 5;
      if (tier < out.current - 5) rec2 = out.current - 5;
      if (rec2 !== tier) out.steps.push(`Rule 1.3: limit moves at most one tier per meeting → ${rec2}% (rules point to ${tier}%).`);
    }
    // Rule 4.3: notes
    const note = out.notes.toLowerCase();
    if (note === "freeze") {
      out.steps.push(`Rule 4.3: note "freeze" → Hold at current ${out.current}% (rules would give ${rec2}%).`);
      rec2 = out.current; out.flags.push("FREEZE");
    } else if (note === "review") {
      out.flags.push("REVIEW: flag for committee discussion");
      out.steps.push(`Rule 4.3: note "review" → recommendation given, flagged for committee discussion.`);
    } else if (note) {
      out.steps.push(`Rule 4.3: note "${out.notes}" shown, not applied.`);
    }
    out.recommended = rec2;
    out.action = rec2 === out.current ? `Hold at ${rec2}%` : rec2 > out.current ? `Raise to ${rec2}%` : `Lower to ${rec2}%`;
    return out;
  });

  // Rule 5: share the high-LTV allowance among states recommended at 95%
  const totalPlanned = rows.reduce((a, r) => a + r.planned, 0);
  const allowance = totalPlanned * allowPct / 100;
  const elig = rows.filter((r) => r.recommended === 95)
    .sort((a, b) => a.hist_rate - b.hist_rate || b.planned - a.planned || a.state.localeCompare(b.state));
  let left = allowance;
  for (const r of rows) r.granted = 0;
  for (const r of elig) { r.granted = Math.min(r.requested, left); left -= r.granted; }
  const demand = elig.reduce((a, r) => a + r.requested, 0);
  return {
    rows,
    allowance: { pct: allowPct, rehearsal: rehearsalAllow !== undefined,
                 pct_source: rehearsalAllow !== undefined ? "REHEARSAL value from the Sheet's rehearsal_allowance_pct column" : "Decision Policy rule 5.1",
                 total_planned_source: "sum of planned_volume_musd in the lender's Sheet", total_planned_musd: totalPlanned,
                 allowance_musd: allowance, demand_musd: demand, unallocated_musd: left,
                 order: elig.map((r) => r.state) },
    yield: y, yield_ok: yieldOk,
    thresholds: { p50, p75, dti_threshold: nat.dti_threshold, spread: nat.spread_median_recent_pp },
  };
}

// ---------------------------------------------------------------- rendering (display only; no policy logic here)
let VIEW = "cards";
const usd = (x, d = 0) => `$${Number(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}M`;
const niceDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const tierClass = (t) => (TIERS.includes(t) ? `t${t}` : "tna");

function renderSources(sheet, y) {
  const m = SUMMARY.meta;
  $("sources").innerHTML = `
    <li><h3>The lender's Sheet</h3><p>${sheet.live ? `Google Sheet "LTV limits - states" (live CSV): current limits, planned volumes and notes. Values are fictional.`
      : `<span class="warn">TEMPORARY demo copy (sheet_demo.csv), not yet the live Google Sheet.</span> Values are fictional.`}</p>
      <small>Read ${new Date(sheet.fetched_at).toLocaleString()}</small></li>
    <li><h3>Today's interest rate</h3><p>${y.error ? `<span class="warn">10-year Treasury yield unavailable (${esc(y.error)})</span>`
      : `10-year Treasury par yield <b>${fmt(y.value)}%</b> for ${niceDate(y.date)}, from the <a href="${esc(y.source_url)}" target="_blank" rel="noopener">U.S. Treasury</a>.`}</p>
      <small>${y.error ? "" : `Read ${new Date(y.fetched_at).toLocaleString()}`}</small></li>
    <li><h3>25 years of loan history</h3><p>Stored summary of <b>${m.population_loans.toLocaleString("en-US")}</b> purchase loans from Freddie Mac's Single-Family Loan-Level Dataset sample files, vintages ${m.vintages}.</p>
      <small>Performance to ${m.performance_cutoff}. Summary generated ${m.generated.slice(0, 10)}</small></li>`;
}

function renderStrip(res) {
  const y = res.yield, a = res.allowance, spread = res.thresholds.spread, m = SUMMARY.meta;
  const stat = (lab, num, sub) => `<div class="stat"><div class="lab">${lab}</div><div class="num">${num}</div><div class="sub">${sub}</div></div>`;
  $("strip").innerHTML =
    stat(`<span class="live ${y.error ? "off" : ""}"></span>10-year Treasury yield`, y.error ? "n/a" : `${fmt(y.value)}%`, y.error ? "Live source unavailable" : `Live, for ${niceDate(y.date)}`) +
    stat("Estimated mortgage rate", y.error ? "n/a" : `${fmt(y.value + spread)}%`, `Yield plus ${fmt(spread, 3)} points`) +
    stat("Loans analysed", m.population_loans.toLocaleString("en-US"), `Freddie Mac, ${m.vintages.replace("-", " to ")}`) +
    stat("High-LTV allowance", usd(a.allowance_musd, 1), `${a.rehearsal ? `<span class="warn">REHEARSAL ${fmt(a.pct, 1)}%</span>` : `${fmt(a.pct, 1)}%`} of ${usd(a.total_planned_musd)} planned`);
}

const workingHTML = (r) => `<ol>${r.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>`;

function cardHTML(r, th) {
  const pos = (v, lo, hi) => Math.max(0, Math.min(100, (100 * (v - lo)) / (hi - lo)));
  const top = Math.max(5, r.hist_rate || 0), verb = r.action.split(" ")[0];
  const plain = r.notes && !["freeze", "review"].includes(r.notes.toLowerCase());
  const flagText = (f) => (f === "FREEZE" ? "FREEZE: held at the current limit" : f);
  const flags = r.flags.map((f) => `<div class="flag">${esc(flagText(f))}</div>`).join("") + (plain ? `<div class="flag plain">Note: ${esc(r.notes)}</div>` : "");
  const act = !r.recommended ? esc(r.action) : r.recommended === r.current ? `<b>${esc(r.yield_used === undefined ? "Hold, no live data" : "Hold")}</b><br>no change` : `<b>${esc(verb)}</b><br>from ${r.current}%`;
  const meter = (label, value, fill, ticks, note) => `<div class="meter"><div class="row"><span>${label}</span><b>${value}</b></div>
      <div class="track"><span class="fill" style="width:${fill}%"></span>${ticks.map((t) => `<span class="tick" style="left:${t}%"></span>`).join("")}</div><small>${note}</small></div>`;
  return `<article class="card ${tierClass(r.recommended)}">
    <div class="top"><h3>${esc(r.state_name || r.state)}</h3><span class="pill">${esc(TIER_NAME[r.recommended] || "Not covered")}</span></div>
    <div class="rec"><div class="num">${r.recommended ? `${r.recommended}%` : "n/a"}</div><div class="act">${act}</div></div>
    <div class="ladder" aria-hidden="true">${TIERS.map((t) => `<div class="${t === r.recommended ? "on" : ""} ${t === r.current ? "now" : ""}"><i></i>${t}%${t === r.current ? " now" : ""}</div>`).join("")}</div>
    ${r.hist_rate === undefined ? "" : meter("High-LTV default rate", `${fmt(r.hist_rate)}%`, pos(r.hist_rate, 0, top), [pos(th.p50, 0, top), pos(th.p75, 0, top)], `Marks: P50 ${fmt(th.p50)}%, P75 ${fmt(th.p75)}%`)}
    ${r.stressed_dti === undefined ? "" : meter("Stressed debt-to-income", fmt(r.stressed_dti, 1), pos(r.stressed_dti, 0, 60), [pos(th.dti_threshold, 0, 60)], `Mark: tightens at ${th.dti_threshold}`)}
    ${r.recommended === 95 ? `<div class="grant">Allowance: ${usd(r.granted, 1)} of ${usd(r.requested)} requested</div>` : ""}
    ${flags ? `<div class="flags">${flags}</div>` : ""}
    <div class="foot"><details class="work" data-st="${esc(r.state)}"><summary>Show the working</summary>${workingHTML(r)}</details><button type="button" class="link" data-why="${esc(r.state)}" aria-label="Ask why ${esc(r.state_name)} is at this level">Ask why</button></div>
  </article>`;
}

function renderTable(res) {
  const open = new Set([...document.querySelectorAll("#results details[open]")].map((d) => d.dataset.st));
  const a = res.allowance, th = res.thresholds, count = (w) => res.rows.filter((r) => r.action.startsWith(w)).length;
  const parts = [["Lower", "lower"], ["Raise", "raise"], ["Hold", "hold"]].map(([k, l]) => [count(k), l]).filter(([c]) => c).map(([c, l]) => `${l} ${c}`);
  const what = a.rehearsal || res.rows.some((r) => r.yield_label === "REHEARSAL") ? "Rehearsal, not live" : "Today";
  $("headline").textContent = parts.length ? `${what}: ${parts.join(", ")}` : "Recommended limits by state";
  const body = res.rows.map((r) => `
    <tr><td><b>${esc(r.state)}</b> ${esc(r.state_name)}</td><td>${r.current}%</td><td>${r.hist_rate === undefined ? "n/a" : `${fmt(r.hist_rate)}%`}</td><td>${r.base ? `${r.base}%` : "n/a"}</td>
      <td>${fmt(r.stressed_dti, 1)}<br><small>${esc(r.yield_label || "")}</small></td><td><b>${r.recommended ? `${r.recommended}%` : "n/a"}</b><br><small>${esc(r.action)}</small></td>
      <td>${r.recommended === 95 ? `${usd(r.granted, 1)} of ${usd(r.requested)}` : "Not eligible"}</td><td>${esc(r.notes)}${r.flags.length ? `<br><small class="warn">${r.flags.map(esc).join("; ")}</small>` : ""}</td></tr>`).join("");
  const grants = a.order.map((st) => res.rows.find((r) => r.state === st)).filter((r) => r.granted > 0);
  $("results").innerHTML = `
    <div class="cards" id="cards">${res.rows.map((r) => cardHTML(r, th)).join("")}</div>
    <div class="tablebox" id="table"><table><thead><tr><th>State</th><th>Current limit</th><th>High-LTV default rate</th><th>Base tier</th><th>Stressed DTI</th><th>Recommended</th><th>Allowance</th><th>Notes</th></tr></thead><tbody>${body}</tbody></table></div>
    <div class="allow">
      <div><h3>${usd(a.allowance_musd, 1)} to share</h3><p>Rule 5: loans above 90% LTV are capped at ${fmt(a.pct, 1)}%${a.rehearsal ? " <span class='warn'>(REHEARSAL value)</span>" : ""} of ${usd(a.total_planned_musd)} planned volume.</p></div>
      <div><div class="bar" role="img" aria-label="${grants.map((r) => `${esc(r.state)} ${usd(r.granted, 1)}`).join(", ") || "Nothing allocated"}">${grants.map((r) => `<span style="width:${(100 * r.granted) / a.allowance_musd}%">${esc(r.state)} ${usd(r.granted, 1)}</span>`).join("")}</div>
        <p>${a.order.length
          ? `Requests from states at 95%: ${usd(a.demand_musd)}${a.demand_musd > a.allowance_musd ? ", more than the allowance" : ""}. Shared in order: ${a.order.map(esc).join(", then ")} (lowest default rate first; tie-break larger volume, then A-Z). Unallocated: ${usd(a.unallocated_musd, 1)}.`
          : `Only states recommended at 95% can use it. None are today, so all ${usd(a.unallocated_musd, 1)} stays unallocated.`}</p></div>
    </div>`;
  document.querySelectorAll("#results details.work").forEach((d) => { if (open.has(d.dataset.st)) d.open = true; });
  document.querySelectorAll("[data-why]").forEach((b) => b.addEventListener("click", () => { $("stateSel").value = b.dataset.why; onAsk("why"); }));
  $("thr").textContent = `Thresholds from the big data: P50 ${fmt(th.p50)}%, P75 ${fmt(th.p75)}%, DTI threshold ${th.dti_threshold}, mortgage-to-Treasury spread ${fmt(th.spread, 3)} points.`;
  renderStrip(res);
  setView(VIEW);
}

function setView(v) {
  VIEW = v;
  const t = v === "table";
  if ($("cards")) { $("cards").hidden = t; $("table").hidden = !t; }
  $("vCards").setAttribute("aria-pressed", String(!t));
  $("vTable").setAttribute("aria-pressed", String(t));
}

// The model's plain text -> safe HTML (escaped first; only bold, bullet lines and simple tables become tags).
function answerHTML(text) {
  const bold = (t) => t.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  let out = "", open = "";
  const block = (want) => {
    if (want === open) return;
    out += { ul: "</ul>", table: "</table></div>", "": "" }[open] + { ul: "<ul>", table: `<div class="atable"><table>`, "": "" }[want];
    open = want;
  };
  for (const raw of esc(text).split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^\|.*\|$/.test(line)) {
      if (/^[|\s:-]+$/.test(line)) continue;   // the |---|---| row
      const tag = open === "table" ? "td" : "th";
      block("table");
      out += `<tr>${line.slice(1, -1).split("|").map((c) => `<${tag}>${bold(c.trim())}</${tag}>`).join("")}</tr>`;
    } else if (/^[-•*]\s+/.test(line)) {
      block("ul");
      out += `<li>${bold(line.replace(/^[-•*]\s+/, ""))}</li>`;
    } else {
      block("");
      out += `<p>${bold(line.replace(/^#+\s*/, ""))}</p>`;
    }
  }
  block("");
  return out;
}

function renderPolicy() {
  $("policyText").innerHTML = POLICY.split("\n").slice(1).map((l) => {
    const m = l.match(/^(\d)\. ([^:]+): (.*)$/);
    return m ? `<details${m[1] === "1" ? " open" : ""}><summary>${m[1]}. ${esc(m[2])}</summary><p>${esc(m[3][0].toUpperCase() + m[3].slice(1))}</p></details>` : `<p>${esc(l)}</p>`;
  }).join("");
}

// compact context for the AI: computed results only, no raw rows
function aiContext(res, extra) {
  const r2 = (x) => Math.round(x * 100) / 100, a = res.allowance;   // no floating-point tails in the AI's text
  return {
    computed_at: new Date().toISOString(),
    live_yield: res.yield.error ? { unavailable: res.yield.error } : { value_pct: res.yield.value, date: res.yield.date, source: "U.S. Treasury" },
    thresholds: { ...res.thresholds, source: "Freddie Mac SFLLD stored summary" },
    allowance: { ...a, allowance_musd: r2(a.allowance_musd), demand_musd: r2(a.demand_musd), unallocated_musd: r2(a.unallocated_musd) },
    states: res.rows.map((r) => ({ state: r.state, current: r.current, recommended: r.recommended, action: r.action,
      flags: r.flags, notes: r.notes, hist_rate_pct: r.hist_rate, base_tier: r.base, stressed_dti: r.stressed_dti && +r.stressed_dti.toFixed(1),
      yield_used: r.yield_used, yield_label: r.yield_label, reversing_10y_yield: r.yield_matters === false ? "none: 85% rests on default history, not on the live yield" : r.flip_yield && +r.flip_yield.toFixed(2),
      granted_musd: r2(r.granted || 0), working: r.steps })),
    ...extra,
  };
}

function insightContext(kind) {
  const I = SUMMARY.insights, S = SUMMARY.states, sheet = ["CA", "FL", "NV", "AZ", "TX", "OH", "NY", "IL"];
  if (kind === "trend") return { big_data_question: "high-LTV default trend since 2010 by state (pp per year, from yearly vintage rates)",
    trends: Object.fromEntries(sheet.map((s) => [s, { trend_pp_per_year: S[s]?.trend_pp_per_year, hiltv_rate_pct: S[s]?.hiltv_default_rate_pct,
      recent_2015plus_pct: S[s]?.hiltv_default_rate_recent_pct, series_2010plus: S[s]?.hiltv_series_2010plus }])) };
  if (kind === "dti") return { big_data_question: "default rate by DTI band and the high-LTV x high-DTI combination", I3: I.I3 };
  return { insights: I };
}

async function ask(question, extra = {}) {
  $("answer").innerHTML = `<p class="q">${esc(question)}</p><div class="sk"></div><div class="sk" style="width:88%"></div><div class="sk" style="width:94%"></div><div class="sk" style="width:60%"></div>`;
  try {
    const r = await fetch(CONFIG.WORKER + "/api/explain", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, policy: POLICY, context: aiContext(LAST, extra) }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    $("answer").innerHTML = `<p class="q">${esc(question)}</p><div class="a">${answerHTML(d.answer)}</div>
      <p class="meta">Answered by ${esc(d.model)} at ${new Date(d.answered_at).toLocaleString()} from the computed results on this page.</p>`;
  } catch (e) {
    $("answer").innerHTML = `<p class="warn">The AI explanation is unavailable (${esc(e.message || e)}). The recommendations above are computed by the page and still apply.</p>`;
  }
}

// Every question re-reads the Sheet and the live yield (nothing is cached between questions).
async function run() {
  $("status").textContent = "Reading the Sheet and the live Treasury yield…";
  try {
    const [sheet, y] = await Promise.all([loadSheet(), loadYield()]);
    renderSources(sheet, y);
    LAST = evaluate(sheet, y);
    renderTable(LAST);
    $("status").textContent = `Computed ${new Date().toLocaleString()}.`;
    return LAST;
  } catch (e) {
    $("status").innerHTML = `<span class="warn">Could not load data: ${esc(e.message || e)}</span>`;
    throw e;
  }
}

let BUSY = false;   // one question at a time
const askButtons = () => document.querySelectorAll("[data-ask], [data-why], #askForm button");

async function onAsk(kind) {
  if (BUSY) return;
  BUSY = true;
  askButtons().forEach((b) => (b.disabled = true));
  $("answer").innerHTML = `<div class="sk"></div><div class="sk" style="width:80%"></div>`;
  $("ask").scrollIntoView({ block: "start" });
  try { await answerFor(kind); }
  catch (e) { $("answer").innerHTML = `<p class="warn">Could not load the data: ${esc(e.message || e)}</p>`; }
  finally { BUSY = false; askButtons().forEach((b) => (b.disabled = false)); }
}

async function answerFor(kind) {
  await run();
  const st = $("stateSel").value;
  const qs = {
    today: ["What should we do today? Give each state's recommended maximum LTV with the reason, and how the high-LTV allowance is shared.", {}],
    why: [`Why is ${st} at its recommended level?`, {}],
    trend: ["Which of our states has the highest high-LTV default rate, and is it rising?", insightContext("trend")],
    dti: ["How much riskier are high-LTV loans when the borrower's DTI is also high?", insightContext("dti")],
    free: [$("freeQ").value.trim() || "What can this tool answer?", insightContext("all")],
  };
  const [q, extra] = qs[kind];
  await ask(q, extra);
}

async function init() {
  SUMMARY = await (await fetch(CONFIG.SUMMARY, { cache: "no-store" })).json();
  const sel = $("stateSel");
  ["CA", "TX", "FL", "NY", "IL", "AZ", "OH", "NV"].forEach((s) => sel.add(new Option(s, s)));
  document.querySelectorAll("[data-ask]").forEach((b) => b.addEventListener("click", () => onAsk(b.dataset.ask)));
  $("askForm").addEventListener("submit", (e) => { e.preventDefault(); if ($("freeQ").value.trim()) onAsk("free"); else $("freeQ").focus(); });
  $("refresh").addEventListener("click", () => run().catch(() => {}));
  $("vCards").addEventListener("click", () => setView("cards"));
  $("vTable").addEventListener("click", () => setView("table"));
  renderPolicy();
  await run();
}
init();
