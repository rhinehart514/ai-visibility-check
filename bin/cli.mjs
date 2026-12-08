#!/usr/bin/env node
// ai-visibility-check: does AI search name your brand, who does it name instead,
// and which pages does it cite? Plus an off-site footprint check.
// Zero dependencies. Node 20+.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const DEFAULT_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash"];
const UA = "ai-visibility-check/1.0 (+https://github.com/rhinehart514/ai-visibility-check)";

const HELP = `ai-visibility-check

Check whether AI search (Gemini with Google Search today) names your brand,
who it names instead, and which pages it cites.

Usage
  ai-visibility-check --brand "Acme" --domain acme.com --prompts prompts.txt
  ai-visibility-check --brand "Acme" --domain acme.com --prompt "best tool for X" --prompt "..."
  ai-visibility-check footprint --brand "Acme" --domain acme.com

Check options
  --brand <name>        Brand name to look for in answers (repeat for aliases)
  --domain <domain>     Your site; a cited page on this domain counts as "cited"
  --prompt <text>       A question to ask (repeatable)
  --prompts <file>      File with one question per line (# comments allowed)
  --competitor <name>   A competitor to track by name (repeatable)
  --runs <n>            Ask each prompt n times (default 1; 3 recommended)
  --model <id>          Gemini model, or a comma list to fall back through
                        (default ${DEFAULT_MODELS.join(",")})
  --json                Print machine-readable JSON instead of tables
  -h, --help            Show this help

Footprint options
  --brand, --domain, --json as above
  --slug <site=slug>    Directory slug, e.g. --slug g2=acme (repeatable;
                        sites: alternativeto, saashub, g2, producthunt).
                        Defaults to a slug guessed from the brand name.

Environment
  GEMINI_API_KEY (or GOOGLE_GENERATIVE_AI_API_KEY)   required for the check
  Search grounding needs a Google Cloud project with billing enabled.
`;

function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      brand: { type: "string", multiple: true },
      domain: { type: "string" },
      prompt: { type: "string", multiple: true },
      prompts: { type: "string" },
      competitor: { type: "string", multiple: true },
      runs: { type: "string", default: "1" },
      model: { type: "string" },
      slug: { type: "string", multiple: true },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  return { values, positionals };
}

const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
const lower = (s) => String(s).toLowerCase();
const cleanDomain = (d) => d.trim().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (n) => (n == null ? "n/a" : `${Math.round(n * 100)}%`);
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function table(rows, headers) {
  const w = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(w[i])).join("  ").trimEnd();
  return [line(headers), line(w.map((n) => "-".repeat(n))), ...rows.map(line)].join("\n");
}

// ---------- check ----------

class BillingError extends Error {}

function apiKey() {
  const k = process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!k) die("Missing API key. Set GEMINI_API_KEY (or GOOGLE_GENERATIVE_AI_API_KEY).\nGet one at https://aistudio.google.com/apikey");
  return k;
}

async function resolveRedirect(uri) {
  // Grounding returns vertexaisearch redirect links; follow one hop to the real page.
  try {
    const r = await fetch(uri, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(8000) });
    return r.headers.get("location") || uri;
  } catch { return uri; }
}

function makeCaller(key, models) {
  const state = { model: models[0] };
  async function call(prompt) {
    let last, saw429 = false;
    for (let pass = 0; pass < 2; pass++) {
      for (const m of models) {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }] }),
          signal: AbortSignal.timeout(90000),
        });
        if (r.ok) { state.model = m; return r.json(); }
        const body = (await r.text()).split(key).join("***");
        const msg = (() => { try { return JSON.parse(body).error?.message || body; } catch { return body; } })();
        last = `${r.status} ${m}: ${msg.slice(0, 300)}`;
        if (r.status === 429) saw429 = true;
        if (r.status !== 429 && r.status !== 503 && r.status !== 404) throw new Error(last);
      }
      if (pass === 0) await sleep(20000);
    }
    if (saw429) throw new BillingError(last);
    throw new Error(last);
  }
  return { call, state };
}

// Names the answer puts forward: bolded names and list-item leads. Heuristic, not NER.
function autoNames(text) {
  const out = new Set();
  for (const m of text.matchAll(/\*\*([^*\n]{2,60})\*\*/g)) out.add(m[1]);
  for (const m of text.matchAll(/^\s*(?:[-*]|\d+\.)\s+([A-Z][\w.&+' -]{1,40}?)(?:\s*[:(–—-]\s)/gm)) out.add(m[1]);
  return [...out]
    .map((s) => s.replace(/[:.]+$/, "").trim())
    .filter((s) => s && s.split(/\s+/).length <= 5 && /[A-Za-z]/.test(s) && !/[.?!]$/.test(s));
}

async function runCheck(v) {
  const brands = (v.brand || []).map((s) => s.trim()).filter(Boolean);
  if (!brands.length) die("--brand is required. See --help.");
  if (!v.domain) die("--domain is required. See --help.");
  const domain = cleanDomain(v.domain);
  const prompts = [...(v.prompt || [])];
  if (v.prompts) {
    let txt;
    try { txt = readFileSync(v.prompts, "utf8"); } catch { die(`Can't read prompts file: ${v.prompts}`); }
    prompts.push(...txt.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
  }
  if (!prompts.length) die("Give at least one --prompt or a --prompts file. See --help.");
  const runs = Math.max(1, parseInt(v.runs, 10) || 1);
  const models = (v.model || DEFAULT_MODELS.join(",")).split(",").map((m) => m.trim()).filter(Boolean);
  const competitors = (v.competitor || []).map((s) => s.trim()).filter(Boolean);
  const { call, state } = makeCaller(apiKey(), models);

  const results = [];
  let billing = null;
  outer: for (const prompt of prompts) {
    for (let i = 0; i < runs; i++) {
      try {
        const j = await call(prompt);
        const c = j.candidates?.[0] || {};
        const text = (c.content?.parts || []).map((p) => p.text || "").join("");
        const gm = c.groundingMetadata || {};
        const sources = await Promise.all((gm.groundingChunks || []).map(async (ch) => ({
          title: ch.web?.title || null,
          url: ch.web?.uri ? await resolveRedirect(ch.web.uri) : null,
        })));
        const named = brands.some((b) => lower(text).includes(lower(b)));
        const cited = sources.some((s) => [s.title, s.url].some((x) => x && lower(x).includes(domain)));
        const isBrand = (n) => brands.some((b) => lower(n).includes(lower(b)) || lower(b).includes(lower(n)));
        const namedInstead = [...new Set([
          ...competitors.filter((n) => lower(text).includes(lower(n))),
          ...autoNames(text),
        ])].filter((n) => !isBrand(n));
        results.push({ prompt, run: i + 1, named, cited, namedInstead, searchQueries: gm.webSearchQueries || [], sources, answer: text });
        if (!v.json) process.stderr.write(".");
      } catch (e) {
        if (e instanceof BillingError) { billing = e.message; break outer; }
        results.push({ prompt, run: i + 1, error: String(e.message || e) });
        if (!v.json) process.stderr.write("x");
      }
    }
  }
  if (!v.json) process.stderr.write("\n");

  if (billing) {
    die([
      "Gemini returned 429 (RESOURCE_EXHAUSTED) on every model tried.",
      "",
      "Most common cause: Google Search grounding needs a Google Cloud project with",
      "billing enabled. Free-tier keys from a project without billing get 429 here.",
      "Fix: open https://aistudio.google.com/apikey, find the key's project, and enable",
      "billing on it (https://console.cloud.google.com/billing). Then run again.",
      "",
      "If billing is already on, you hit a rate limit: wait a minute or use fewer --runs.",
      "",
      `API said: ${billing}`,
    ].join("\n"), 2);
  }

  const ok = results.filter((r) => !r.error);
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return null; } };
  const tally = (list, key) => {
    const m = {};
    for (const x of list) for (const k of key(x)) if (k) m[k] = (m[k] || 0) + 1;
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  };
  const summary = {
    brand: brands, domain, model: state.model, runs, date: new Date().toISOString(),
    prompts: prompts.length, answered: ok.length, errors: results.length - ok.length,
    namedRate: ok.length ? +(ok.filter((r) => r.named).length / ok.length).toFixed(2) : null,
    citedRate: ok.length ? +(ok.filter((r) => r.cited).length / ok.length).toFixed(2) : null,
    namedInstead: tally(ok, (r) => r.namedInstead).slice(0, 15),
    citedWhereMissing: tally(ok.filter((r) => !r.named), (r) => [...new Set(r.sources.map((s) => s.title || host(s.url)))]).slice(0, 15),
  };

  if (v.json) { console.log(JSON.stringify({ summary, results }, null, 2)); return; }

  // Aggregate per prompt across runs.
  const per = prompts.map((p) => {
    const rs = ok.filter((r) => r.prompt === p);
    return [
      trunc(p, 60),
      rs.length ? `${rs.filter((r) => r.named).length}/${rs.length}` : "err",
      rs.length ? `${rs.filter((r) => r.cited).length}/${rs.length}` : "err",
      trunc([...new Set(rs.flatMap((r) => r.namedInstead))].slice(0, 4).join(", ") || "-", 50),
    ];
  });
  console.log(`\n${brands[0]} (${domain}) on ${state.model}, ${runs} run${runs > 1 ? "s" : ""} per prompt\n`);
  console.log(table(per, ["Prompt", "Named", "Cited", "Others named"]));
  console.log(`\nNamed in ${pct(summary.namedRate)} of answers, cited in ${pct(summary.citedRate)}. ${summary.answered} answered, ${summary.errors} errors.`);
  if (summary.namedInstead.length) {
    console.log("\nOthers named (all answers)\n");
    console.log(table(summary.namedInstead.slice(0, 10), ["Name", "Answers"]));
  }
  if (summary.citedWhereMissing.length) {
    console.log(`\nPages cited when ${brands[0]} was missing\n`);
    console.log(table(summary.citedWhereMissing.slice(0, 10), ["Source", "Answers"]));
  }
  for (const r of results.filter((r) => r.error)) console.log(`\nERROR  ${trunc(r.prompt, 60)}: ${r.error}`);
  console.log("\nOne run is noisy. Use --runs=3 before drawing conclusions. --json for full answers and URLs.");
}

// ---------- footprint ----------

async function getJSON(url) {
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function pageStatus(url) {
  try {
    const r = await fetch(url, { headers: { "user-agent": UA }, redirect: "follow", signal: AbortSignal.timeout(15000) });
    if (r.status === 404 || r.status === 410) return "missing";
    if (r.ok) return "live";
    return `unknown (${r.status})`; // Cloudflare 403s are unknown, not missing
  } catch (e) { return `unknown (${e.name})`; }
}

function gh(args) {
  try { return JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); }
  catch { return null; }
}

async function runFootprint(v) {
  const brand = (v.brand || [])[0];
  if (!brand) die("--brand is required. See --help.");
  if (!v.domain) die("--domain is required. See --help.");
  const domain = cleanDomain(v.domain);
  const out = { brand, domain, date: new Date().toISOString() };

  // Wikidata: an item whose official website (P856) is this domain, else label matches.
  try {
    const hits = [];
    for (const u of [`https://${domain}/`, `https://${domain}`, `https://www.${domain}/`, `https://www.${domain}`]) {
      const j = await getJSON(`https://www.wikidata.org/w/api.php?action=query&list=search&format=json&srsearch=${encodeURIComponent(`haswbstatement:P856=${u}`)}`);
      for (const h of j.query?.search || []) hits.push(h.title);
    }
    const j = await getJSON(`https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&limit=5&search=${encodeURIComponent(brand)}`);
    out.wikidata = {
      byWebsite: [...new Set(hits)],
      labelMatches: (j.search || []).map((s) => ({ id: s.id, label: s.label, description: s.description || "" })),
    };
  } catch (e) { out.wikidata = { error: String(e.message) }; }

  // Hacker News: stories linking the domain.
  try {
    const j = await getJSON(`https://hn.algolia.com/api/v1/search?tags=story&restrictSearchableAttributes=url&hitsPerPage=50&query=${encodeURIComponent(domain)}`);
    const hits = (j.hits || []).filter((h) => lower(h.url || "").includes(domain));
    const item = (h) => ({ title: h.title, points: h.points, date: h.created_at?.slice(0, 10), url: `https://news.ycombinator.com/item?id=${h.objectID}` });
    out.hackerNews = {
      stories: hits.length,
      showHN: hits.filter((h) => /^show hn/i.test(h.title || "")).map(item),
      top: [...hits].sort((a, b) => (b.points || 0) - (a.points || 0)).slice(0, 5).map(item),
    };
  } catch (e) { out.hackerNews = { error: String(e.message) }; }

  // GitHub: READMEs mentioning the domain (needs gh auth), and repos about it.
  const code = gh(["search", "code", domain, "--filename", "README.md", "--limit", "50", "--json", "repository,path"]);
  out.githubMentions = code
    ? [...new Map(code.map((c) => [c.repository.nameWithOwner, { repo: c.repository.nameWithOwner, path: c.path }])).values()]
    : { error: "skipped: README code search needs the GitHub CLI (gh) logged in" };
  let repos = gh(["search", "repos", domain, "--limit", "20", "--json", "fullName,stargazersCount,url"]);
  if (!repos) {
    try {
      const j = await getJSON(`https://api.github.com/search/repositories?per_page=20&q=${encodeURIComponent(domain)}`);
      repos = (j.items || []).map((r) => ({ fullName: r.full_name, stargazersCount: r.stargazers_count, url: r.html_url }));
    } catch (e) { repos = { error: String(e.message) }; }
  }
  out.githubRepos = repos;

  // Directory pages. Slugs come from --slug site=slug, else a guess from the brand.
  const guess = lower(brand).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const slugs = Object.fromEntries((v.slug || []).map((s) => s.split("=").map((x) => x.trim())));
  const tpl = {
    alternativeto: (s) => `https://alternativeto.net/software/${s}/about/`,
    saashub: (s) => `https://www.saashub.com/${s}`,
    g2: (s) => `https://www.g2.com/products/${s}/reviews`,
    producthunt: (s) => `https://www.producthunt.com/products/${s}`,
  };
  out.directories = {};
  for (const [site, f] of Object.entries(tpl)) {
    const url = f(slugs[site] || guess);
    out.directories[site] = { url, slug: slugs[site] ? "given" : "guessed", status: await pageStatus(url) };
  }

  // robots.txt: which AI search crawlers are blocked at the root.
  try {
    const r = await fetch(`https://${domain}/robots.txt`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(15000) });
    const txt = r.ok ? await r.text() : "";
    const bots = ["OAI-SearchBot", "ChatGPT-User", "PerplexityBot", "Claude-SearchBot", "Claude-User", "Googlebot", "GPTBot", "ClaudeBot", "Google-Extended"];
    const groups = []; let cur = null;
    for (const raw of txt.split("\n")) {
      const line = raw.replace(/#.*/, "").trim(); if (!line) continue;
      const [k, ...rest] = line.split(":"); const val = rest.join(":").trim(); const kk = k.trim().toLowerCase();
      if (kk === "user-agent") { if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); } cur.agents.push(val.toLowerCase()); }
      else if (cur && (kk === "disallow" || kk === "allow")) cur.rules.push([kk, val]);
    }
    const blocked = (bot) => {
      const g = groups.find((g) => g.agents.includes(bot.toLowerCase())) || groups.find((g) => g.agents.includes("*"));
      return !!g && g.rules.some(([k, x]) => k === "disallow" && x === "/") && !g.rules.some(([k, x]) => k === "allow" && x === "/");
    };
    out.robots = { found: r.ok, checked: bots, blockedAtRoot: bots.filter(blocked) };
  } catch (e) { out.robots = { error: String(e.message) }; }

  if (v.json) { console.log(JSON.stringify(out, null, 2)); return; }

  const err = (x) => x && !Array.isArray(x) && x.error;
  const rows = [];
  if (err(out.wikidata)) rows.push(["Wikidata", "error", out.wikidata.error]);
  else rows.push(["Wikidata", out.wikidata.byWebsite.length ? "found" : "missing",
    out.wikidata.byWebsite.length ? `item with official website ${domain}: ${out.wikidata.byWebsite.join(", ")}`
      : `no item lists ${domain} as official website${out.wikidata.labelMatches.length ? ` (label matches: ${out.wikidata.labelMatches.slice(0, 3).map((m) => m.id).join(", ")})` : ""}`]);
  if (err(out.hackerNews)) rows.push(["Hacker News", "error", out.hackerNews.error]);
  else rows.push(["Hacker News", out.hackerNews.stories ? "found" : "missing",
    `${out.hackerNews.stories}${out.hackerNews.stories === 50 ? "+" : ""} stories link ${domain}, ${out.hackerNews.showHN.length} Show HN${out.hackerNews.top[0] ? `; top: ${trunc(out.hackerNews.top[0].title, 40)} (${out.hackerNews.top[0].points} pts)` : ""}`]);
  if (err(out.githubMentions)) rows.push(["GitHub READMEs", "skipped", out.githubMentions.error]);
  else rows.push(["GitHub READMEs", out.githubMentions.length ? "found" : "missing", `${out.githubMentions.length} repos mention ${domain} in a README`]);
  if (err(out.githubRepos)) rows.push(["GitHub repos", "error", out.githubRepos.error]);
  else rows.push(["GitHub repos", out.githubRepos.length ? "found" : "missing", out.githubRepos.slice(0, 3).map((r) => `${r.fullName} (${r.stargazersCount}*)`).join(", ") || "-"]);
  for (const [site, d] of Object.entries(out.directories)) rows.push([site, d.status, `${d.url}${d.slug === "guessed" ? " (slug guessed)" : ""}`]);
  if (err(out.robots)) rows.push(["robots.txt", "error", out.robots.error]);
  else rows.push(["robots.txt", out.robots.found ? (out.robots.blockedAtRoot.length ? "blocks some" : "ok") : "missing",
    out.robots.blockedAtRoot.length ? `blocked at /: ${out.robots.blockedAtRoot.join(", ")}` : "no AI search crawler blocked at /"]);

  console.log(`\nOff-site footprint for ${brand} (${domain})\n`);
  console.log(table(rows, ["Check", "Status", "Detail"]));
  console.log("\n\"unknown\" usually means the site blocks bots (Cloudflare 403); check it in a browser. --json for full detail.");
}

// ---------- main ----------

let parsed;
try { parsed = parse(process.argv.slice(2)); } catch (e) { die(`${e.message}\n\nRun with --help for usage.`); }
const { values, positionals } = parsed;
const cmd = positionals[0] || "check";
if (values.help || cmd === "help") { console.log(HELP); process.exit(0); }
if (cmd === "footprint") await runFootprint(values);
else if (cmd === "check") await runCheck(values);
else die(`Unknown command: ${cmd}\n\n${HELP}`);
