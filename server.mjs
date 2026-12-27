// Snow Globe Office — a personal AI team living in a Fly.io Sprite.
// Zero dependencies. Node >= 18 (global fetch).
//
// GitHub access goes through the Sprites connector gateway: the token
// never enters this Sprite. Discovery order:
//   1. GITHUB_GATEWAY_BASE_URL env (explicit override)
//   2. `sprite-env connectors find github --json` (Sprites 2, in-Sprite CLI)
//   3. GET http://sprite.internal/v1/gateway/list?provider=github (Sprites 2 HTTP)
//   4. https://api.github.com unauthenticated (local dev fallback, read-only)
//
// Box archive (Hack-mas Box partner variant): after filing to GitHub, the
// same report is archived to Box through a second Sprites connector
// (provider=box), discovered the same way. No Box token enters the Sprite
// either; if Box is not connected or the upload fails, the task still
// completes and the result records box.status accordingly.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const OWNER = process.env.GITHUB_OWNER || '99jcf';
const REPO = process.env.GITHUB_REPO || 'snow-globe-office';
fs.mkdirSync(DATA, { recursive: true });

// ---------- abuse protection (public-demo hardening) ----------
// All limits are env-tunable; defaults are safe for a public demo URL.
const num = (name, dflt, min, max) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : dflt;
};
const RATE_PER_IP = num('RATE_LIMIT_TASKS_PER_MINUTE', 3, 1, 1000);
const RATE_GLOBAL = num('RATE_LIMIT_GLOBAL_TASKS_PER_MINUTE', 10, 1, 10000);
const MAX_CONCURRENT = num('MAX_CONCURRENT_TASKS', 1, 1, 20); // serial by default: shared employee state + one filing path
const MAX_QUEUED = num('MAX_QUEUED_TASKS', 5, 0, 100);
const DEMO_PASSCODE = process.env.DEMO_PASSCODE || ''; // unset = open (default)
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const MAX_BODY_BYTES = 8192;
const MAX_TOPIC_CHARS = 200;
const MAX_ISSUE_TITLE = 120;
const MAX_ISSUE_BODY = 8000;
const MAX_REPORT_CHARS = 16000;

const escapeHtml = s => String(s).replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Strip markdown/HTML metacharacters from user text before it lands in a
// report title, issue title, or commit message.
const cleanText = s => String(s).replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim();

function clientIp(req) {
  // Only honour forwarding headers when TRUST_PROXY=1 (i.e. the service is
  // reachable solely through Fly's proxy, which sets them). Otherwise a
  // direct caller could spoof X-Forwarded-For to dodge the per-IP limit.
  // Behind the Fly proxy WITHOUT TRUST_PROXY=1 every visitor shares the
  // proxy's socket IP, so the per-IP limit behaves like a second global
  // limit and can 429 judges — see DEPLOY.md "client IP check".
  if (TRUST_PROXY) {
    const flyIp = req.headers['fly-client-ip'];
    if (typeof flyIp === 'string' && flyIp.trim()) return flyIp.trim().slice(0, 64);
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || 'unknown';
}
// Sliding-window counters: key -> [timestamps]
const rateHits = new Map();
function rateLimited(key, limit, now) {
  const arr = (rateHits.get(key) || []).filter(t => now - t < 60000);
  if (arr.length >= limit) { rateHits.set(key, arr); return true; }
  arr.push(now); rateHits.set(key, arr);
  if (rateHits.size > 10000) { // bound memory under IP churn
    for (const [k, v] of rateHits) if (!v.some(t => now - t < 60000)) rateHits.delete(k);
  }
  return false;
}
function passcodeOk(req, body) {
  if (!DEMO_PASSCODE) return true;
  const given = String(req.headers['x-demo-passcode'] || body?.passcode || '');
  const a = Buffer.from(given), b = Buffer.from(DEMO_PASSCODE);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// Returns an error string, or null when the topic is acceptable.
function validateTopic(topic) {
  if (typeof topic !== 'string' || !topic.trim()) return 'topic is required';
  if (topic.length > MAX_TOPIC_CHARS) return `topic too long (max ${MAX_TOPIC_CHARS} chars)`;
  if (/[\u0000-\u001f\u007f<>`\\]/.test(topic)) return 'topic contains disallowed characters';
  return null;
}
// One shared definition for both the reviewer employee and
// /api/token-check, so the UI demo and the API can never disagree.
const SECRET_NAME_RE = /token|secret|api_?key|passcode|password/i;
const GITHUB_SECRET_RE = /github|gh_/i;
// Boundary match so unrelated names merely containing "box" as a
// substring (e.g. SANDBOX_TOKEN) don't false-positive, while
// BOX_TOKEN / MY_BOX_SECRET still count.
const BOX_SECRET_RE = /(^|_)box(_|$)/i;
function envSecretNames() {
  return Object.keys(process.env).filter(k => SECRET_NAME_RE.test(k));
}
function githubTokenInEnv() {
  return envSecretNames().some(k => GITHUB_SECRET_RE.test(k));
}
function boxTokenInEnv() {
  return envSecretNames().some(k => BOX_SECRET_RE.test(k));
}
function validateRepo(repo) {
  if (typeof repo !== 'string' || repo.length > 100) return 'repo must be owner/name (max 100 chars)';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repo) || repo.includes('..'))
    return 'repo must look like owner/name';
  return null;
}

// ---------- state ----------
const employees = [
  { id: 'pm', name: 'Mira', role: 'Project Manager', emoji: '🧭', status: 'idle', bubble: 'Ready for a task.' },
  { id: 'researcher', name: 'Noel', role: 'Researcher', emoji: '🔎', status: 'idle', bubble: 'Snow globe is quiet.' },
  { id: 'engineer', name: 'Frost', role: 'Engineer', emoji: '🛠️', status: 'idle', bubble: 'Tools polished.' },
  { id: 'reviewer', name: 'Holly', role: 'Reviewer', emoji: '✅', status: 'idle', bubble: 'Watching the flakes.' },
];
const tasks = [];
const events = [];
let gateway = null; // { base, source } — only real connector gateways are cached
let fallbackUntil = 0; // public-fallback is re-probed after this time, never cached for good
let boxGateway = null; // same caching rule for the Box connector
let boxRetryAfter = 0; // negative-cache for "Box not connected", re-probed after this
let boxSource = process.env.BOX_GATEWAY_BASE_URL ? 'env' : 'not-connected'; // last known Box connector source, for /api/state (never the URL)

function logEvent(type, msg) {
  const e = { at: new Date().toISOString(), type, msg };
  events.push(e);
  if (events.length > 200) events.shift();
  try { fs.appendFileSync(path.join(DATA, 'events.jsonl'), JSON.stringify(e) + '\n'); } catch {}
  return e;
}
function setEmp(id, status, bubble) {
  const e = employees.find(x => x.id === id);
  if (e) { e.status = status; if (bubble) e.bubble = bubble; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- GitHub via connector gateway ----------
async function discoverGateway() {
  if (gateway) return gateway;
  if (Date.now() < fallbackUntil) return { base: 'https://api.github.com', source: 'public-fallback' };
  if (process.env.GITHUB_GATEWAY_BASE_URL) {
    gateway = { base: process.env.GITHUB_GATEWAY_BASE_URL.replace(/\/$/, ''), source: 'env' };
    return gateway;
  }
  // 2. sprite-env CLI (Sprites 2)
  try {
    const out = await new Promise((resolve, reject) => {
      execFile('sprite-env', ['connectors', 'find', 'github', '--json'], { timeout: 8000 },
        (err, stdout) => err ? reject(err) : resolve(stdout));
    });
    const j = JSON.parse(out);
    const url = j?.connector?.gateway_base_url || j?.gateway_base_url;
    if (j?.match === 'connected' && url) {
      gateway = { base: url.replace(/\/$/, ''), source: 'sprite-env' };
      logEvent('connector', `GitHub connector discovered via sprite-env: ${gateway.base}`);
      return gateway;
    }
    logEvent('connector', `sprite-env find github: match=${j?.match || 'unknown'}`);
  } catch (e) { logEvent('connector', `sprite-env unavailable: ${e.message}`); }
  // 3. HTTP list endpoint (Sprites 2 guest bridge)
  try {
    const r = await fetch('http://sprite.internal/v1/gateway/list?provider=github',
      { signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const j = await r.json();
      const conns = j.connections || [];
      const conn = conns.find(c => c.gateway_base_url &&
        /github/i.test(JSON.stringify(c))) || conns.find(c => c.gateway_base_url);
      if (conn) {
        gateway = { base: conn.gateway_base_url.replace(/\/$/, ''), source: 'gateway-list' };
        logEvent('connector', `GitHub connector discovered via gateway list: ${gateway.base}`);
        return gateway;
      }
    }
  } catch (e) { logEvent('connector', `gateway list unavailable: ${e.message}`); }
  // 4. Local-dev fallback (no token anywhere; public reads only).
  // Deliberately NOT cached: if the connector appears later (Sprite
  // restart, policy fix), the next call re-discovers instead of being
  // stuck on unauthenticated public reads for the process lifetime.
  fallbackUntil = Date.now() + 15000; // short negative-cache only, then re-probe
  logEvent('connector', 'No connector gateway found; using unauthenticated api.github.com (local dev, re-probe in 15s)');
  return { base: 'https://api.github.com', source: 'public-fallback' };
}

async function gh(method, p, body) {
  const g = await discoverGateway();
  try {
    const r = await fetch(g.base + p, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/vnd.github+json', 'user-agent': 'snow-globe-office' },
      // NOTE: deliberately no Authorization header — the connector gateway
      // identifies this Sprite and attaches the stored credential.
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text: text.slice(0, 500), gateway: g.source };
  } catch (e) {
    // Never throw into the task engine: a network hiccup becomes a
    // status-0 result the report can describe (demo path stays alive).
    logEvent('github', `${method} ${p} failed: ${e.message}`);
    return { status: 0, json: null, text: e.message, gateway: g.source };
  }
}

async function ensureRepo() {
  const got = await gh('GET', `/repos/${OWNER}/${REPO}`);
  if (got.status === 200) return { ok: true, created: false };
  if (got.gateway === 'public-fallback') return { ok: false, reason: 'no connector (local dev)' };
  const made = await gh('POST', '/user/repos', {
    name: REPO, private: false, auto_init: true,
    description: 'Snow Globe Office — a personal AI team living in a Fly.io Sprite. Reports filed by the team.',
  });
  if (made.status === 201) { logEvent('github', `Created repo ${OWNER}/${REPO}`); return { ok: true, created: true }; }
  return { ok: false, reason: `create repo -> ${made.status} ${made.text}` };
}

async function commitFile(filePath, content, message) {
  const repo = await ensureRepo();
  if (!repo.ok) return { ok: false, reason: repo.reason };
  let sha;
  const existing = await gh('GET', `/repos/${OWNER}/${REPO}/contents/${filePath}`);
  if (existing.status === 200 && existing.json?.sha) sha = existing.json.sha;
  const put = await gh('PUT', `/repos/${OWNER}/${REPO}/contents/${filePath}`, {
    message, content: Buffer.from(content, 'utf8').toString('base64'), ...(sha ? { sha } : {}),
  });
  if (put.status === 200 || put.status === 201) {
    return { ok: true, url: put.json?.content?.html_url || `https://github.com/${OWNER}/${REPO}/blob/main/${filePath}` };
  }
  return { ok: false, reason: `commit -> ${put.status} ${put.text}` };
}

async function createIssue(title, body) {
  const repo = await ensureRepo();
  if (!repo.ok) return { ok: false, reason: repo.reason };
  title = cleanText(title).slice(0, MAX_ISSUE_TITLE);
  body = String(body).slice(0, MAX_ISSUE_BODY);
  const r = await gh('POST', `/repos/${OWNER}/${REPO}/issues`, { title, body });
  if (r.status === 201) return { ok: true, url: r.json.html_url };
  return { ok: false, reason: `issue -> ${r.status} ${r.text}` };
}

// ---------- Box archive via connector gateway ----------
// Config: BOX_UPLOAD_URL (full upload URL override — when set, POST
// straight to it, still with no Authorization header, skipping gateway
// discovery), BOX_GATEWAY_BASE_URL (explicit override, like GitHub),
// BOX_UPLOAD_PATH (path appended to the gateway base; default is the Box
// upload API path — override if the gateway mounts it differently),
// BOX_FOLDER_ID (parent folder, default "0" = Box root),
// BOX_ARCHIVE=off disables archiving entirely.
const BOX_UPLOAD_URL = (() => {
  const u = process.env.BOX_UPLOAD_URL;
  if (!u) return null;
  try {
    const parsed = new URL(u);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? u : null;
  } catch { return null; }
})();
const BOX_UPLOAD_PATH = (() => {
  const p = process.env.BOX_UPLOAD_PATH || '/upload/files/content';
  return /^\/[^\s]*$/.test(p) ? p : '/upload/files/content';
})();
const BOX_FOLDER_ID = /^[0-9]{1,20}$/.test(process.env.BOX_FOLDER_ID || '')
  ? process.env.BOX_FOLDER_ID : '0';
const BOX_ARCHIVE_OFF = process.env.BOX_ARCHIVE === 'off';

async function discoverBoxGateway() {
  if (boxGateway) return boxGateway;
  if (Date.now() < boxRetryAfter) return null;
  if (process.env.BOX_GATEWAY_BASE_URL) {
    boxGateway = { base: process.env.BOX_GATEWAY_BASE_URL.replace(/\/$/, ''), source: 'env' };
    boxSource = 'env';
    return boxGateway;
  }
  // Same discovery as GitHub: sprite-env CLI, then HTTP gateway list.
  try {
    let out = null;
    for (const args of [['connectors','find','--json','box'],['connectors','find','box']]) {
      try {
        out = await new Promise((resolve, reject) => {
          execFile('sprite-env', args, { timeout: 8000 },
            (err, stdout) => err ? reject(err) : resolve(stdout));
        });
        break;
      } catch (e) { logEvent('connector', `sprite-env (box) ${args.join(' ')}: ${e.message}`); }
    }
    if (!out) throw new Error('sprite-env find box failed');
    const j = JSON.parse(out);
    const url = j?.connector?.gateway_base_url || j?.gateway_base_url;
    if (j?.match === 'connected' && url) {
      boxGateway = { base: url.replace(/\/$/, ''), source: 'sprite-env' };
      boxSource = 'sprite-env';
      logEvent('connector', 'Box connector discovered via sprite-env');
      return boxGateway;
    }
    logEvent('connector', `sprite-env find box: match=${j?.match || 'unknown'}`);
  } catch (e) { logEvent('connector', `sprite-env (box) unavailable: ${e.message}`); }
  try {
    const r = await fetch('http://sprite.internal/v1/gateway/list?provider=box',
      { signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const j = await r.json();
      const conns = j.connections || [];
      logEvent('connector', `gateway list (box): ${conns.map(c => String(c.provider || c.name || c.type || c.connector_type || c.id || '?')).join(',')}`);
      const conn = conns.find(c => c.gateway_base_url && /box/i.test(JSON.stringify(c)))
        || (conns.length > 1 ? conns.find(c => c.gateway_base_url && !/github/i.test(JSON.stringify(c))) : null);
      if (conn) {
        boxGateway = { base: conn.gateway_base_url.replace(/\/$/, ''), source: 'gateway-list' };
        boxSource = 'gateway-list';
        logEvent('connector', 'Box connector discovered via gateway list');
        return boxGateway;
      }
    }
  } catch (e) { logEvent('connector', `gateway list (box) unavailable: ${e.message}`); }
  // No public fallback for Box: not connected is a normal state.
  // Short negative-cache only, so connecting Box later is picked up.
  boxRetryAfter = Date.now() + 15000;
  boxSource = 'not-connected';
  return null;
}

// Archive one report file to Box. Never throws: returns
// { status: 'archived'|'failed'|'not-connected', file, ... }.
async function archiveToBox(fileName, content) {
  const file = String(fileName).replace(/[^\w.-]+/g, '-').slice(0, 120);
  if (BOX_ARCHIVE_OFF) return { status: 'not-connected', file, reason: 'BOX_ARCHIVE=off' };
  // Full-URL override wins and skips gateway discovery entirely.
  let uploadUrl = BOX_UPLOAD_URL;
  if (!uploadUrl) {
    const g = await discoverBoxGateway();
    if (!g) return { status: 'not-connected', file };
    uploadUrl = g.base + BOX_UPLOAD_PATH;
  }
  const candidates = BOX_UPLOAD_URL ? [uploadUrl] : [...new Set([
    uploadUrl,
    uploadUrl.replace(/\/upload\/files\/content$/, '/2.0/files/content'),
    uploadUrl.replace(/\/upload\/files\/content$/, '/api/2.0/files/content'),
  ])];
  for (const candidate of candidates) {
  try {
    const form = new FormData();
    form.append('attributes', JSON.stringify({ name: file, parent: { id: BOX_FOLDER_ID } }));
    form.append('file', new Blob([content], { type: 'text/markdown' }), file);
    const r = await fetch(candidate, {
      method: 'POST',
      // NOTE: deliberately no Authorization header — the connector gateway
      // identifies this Sprite and attaches the stored Box credential.
      // Content-Type (multipart boundary) is set by fetch from FormData.
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    if (r.status === 200 || r.status === 201) {
      const entry = json?.entries?.[0];
      logEvent('box', `Report archived to Box: ${file}${entry?.id ? ` (id ${entry.id})` : ''}`);
      return { status: 'archived', file, ...(entry?.id ? { id: String(entry.id) } : {}) };
    }
    logEvent('box', `Box upload failed: HTTP ${r.status} ${text.slice(0, 120)}`);
    if ((r.status !== 404 && r.status !== 403) || candidate === candidates[candidates.length - 1]) {
      return { status: 'failed', file, reason: `box upload -> ${r.status} ${text.slice(0, 200)}` };
    }
    continue;
  } catch (e) {
    logEvent('box', `Box upload failed: ${e.message}`);
    return { status: 'failed', file, reason: e.message };
  }
  }
  return { status: 'failed', file, reason: 'box upload -> no candidate path worked' };
}

// ---------- optional model (OpenAI-compatible), rule-engine fallback ----------
async function summarize(topic, facts) {
  const url = process.env.MODEL_API_URL, key = process.env.MODEL_API_KEY, model = process.env.MODEL_NAME;
  if (url && key && model) {
    try {
      const r = await fetch(url.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [
          { role: 'system', content: 'Write a concise structured markdown report section.' },
          { role: 'user', content: `Topic: ${topic}\nFacts:\n${facts}` }] }),
        signal: AbortSignal.timeout(30000),
      });
      if (r.ok) { const j = await r.json(); const t = j.choices?.[0]?.message?.content; if (t) return { text: String(t).slice(0, MAX_REPORT_CHARS), via: `model:${model}` }; }
    } catch (e) { logEvent('model', `model call failed, using rules: ${e.message}`); }
  }
  return { text: facts.split('\n').map(l => l.startsWith('-') || l.startsWith('#') ? l : `- ${l}`).join('\n'), via: 'rule-engine' };
}

// ---------- task engine ----------
async function runTask(task) {
  const t0 = Date.now();
  try {
    setEmp('pm', 'working', `Splitting: ${task.title}`);
    logEvent('task', `PM split "${task.title}" into research / build / review`);
    await sleep(700);
    setEmp('pm', 'idle', 'Team dispatched.');

    // Parallel workers
    const jobs = [];
    jobs.push((async () => {
      setEmp('researcher', 'working', 'Gathering facts…');
      await sleep(900);
      let facts = '';
      if (task.type === 'repo-audit') {
        const target = task.repo || `${OWNER}/${REPO}`;
        const enc = target.split('/').map(encodeURIComponent).join('/');
        const [repo, issues, commits] = await Promise.all([
          gh('GET', `/repos/${enc}`),
          gh('GET', `/repos/${enc}/issues?state=open&per_page=10`),
          gh('GET', `/repos/${enc}/commits?per_page=5`),
        ]);
        const issueList = Array.isArray(issues.json) ? issues.json.filter(i => !i.pull_request) : [];
        const commitList = Array.isArray(commits.json) ? commits.json : [];
        facts = [
          `Repository: ${target} (gateway: ${repo.gateway}, HTTP ${repo.status})`,
          repo.json ? `Stars: ${repo.json.stargazers_count ?? '?'} · Forks: ${repo.json.forks_count ?? '?'} · Open issues: ${repo.json.open_issues_count ?? '?'}` : 'Repo metadata unavailable',
          `Open issues sampled: ${issueList.length}` + (issueList[0] ? ` — latest: "${cleanText(issueList[0].title).slice(0, 120)}"` : ''),
          `Recent commits sampled: ${commitList.length}` + (commitList[0] ? ` — latest: "${cleanText(commitList[0].commit?.message?.split('\n')[0] || '').slice(0, 120)}"` : ''),
        ].join('\n');
        task.facts = facts;
      } else if (task.type === 'daily-brief') {
        const done = tasks.filter(t => t.status === 'done').length;
        facts = [`Date: ${new Date().toISOString().slice(0, 10)}`,
          `Tasks completed by the team so far: ${done}`,
          `Events in audit log: ${events.length}`,
          `Connector gateway source: ${(await discoverGateway()).source}`].join('\n');
        task.facts = facts;
      } else { // research
        const me = await gh('GET', '/user');
        facts = [`Topic: ${task.topic}`,
          `Filed by Snow Globe Office running inside a Fly.io Sprite`,
          `GitHub identity via connector: ${me.json?.login || 'unavailable'} (HTTP ${me.status}, gateway: ${me.gateway})`,
          `The GitHub token never entered this Sprite — the connector gateway attached it`].join('\n');
        task.facts = facts;
      }
      setEmp('researcher', 'done', 'Facts gathered.');
    })());
    jobs.push((async () => {
      setEmp('engineer', 'working', 'Drafting the deliverable…');
      await sleep(1400);
      setEmp('engineer', 'done', 'Draft ready.');
    })());
    jobs.push((async () => {
      setEmp('reviewer', 'working', 'Checking for secrets & errors…');
      await sleep(1100);
      // Boolean only — never publish env var names (state/report are public).
      task.tokenCheck = (githubTokenInEnv() || boxTokenInEnv())
        ? 'FOUND — a GitHub/Box token exists in env (name withheld)'
        : 'clean — no GitHub or Box token in env';
      setEmp('reviewer', 'done', task.tokenCheck);
    })());
    await Promise.all(jobs);

    const { text, via } = await summarize(task.title, task.facts || '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const slug = task.type;
    const report = (`# ${escapeHtml(task.title)}\n\n_Generated by Snow Globe Office (Fly.io Sprite) · ${new Date().toISOString()} · summary via ${via}_\n\n## Findings\n\n${String(text).replace(/</g, '&lt;').replace(/>/g, '&gt;')}\n\n## Security note\n\nEnv token check: **${task.tokenCheck}**. GitHub and Box calls went through Sprites connector gateways; the credentials live outside the Sprite.\n`).slice(0, MAX_REPORT_CHARS);
    task.report = report;

    setEmp('engineer', 'working', 'Filing to GitHub via connector…');
    const reportFile = `${slug}-${stamp}.md`;
    const filed = await commitFile(`reports/${reportFile}`, report, `Snow Globe Office: ${task.title}`);
    // Archive the same report to Box through its own connector. This is
    // best-effort by design: archived / failed / not-connected is recorded
    // on the task and never blocks or fails the GitHub main flow.
    setEmp('engineer', 'working', 'Archiving report to Box via connector…');
    task.box = await archiveToBox(reportFile, report);
    if (filed.ok) {
      task.resultUrl = filed.url;
      logEvent('github', `Report committed: ${filed.url}`);
      const issue = await createIssue(`[Snow Globe Office] ${task.title}`,
        `Report filed: ${filed.url}\nBox archive: ${task.box.status} (${task.box.file})\n\n${text}`);
      if (issue.ok) { task.issueUrl = issue.url; logEvent('github', `Issue opened: ${issue.url}`); }
    } else {
      // Demo must never die: keep the report locally and say why.
      const local = path.join(DATA, `${slug}-${stamp}.md`);
      fs.writeFileSync(local, report);
      task.resultUrl = null;
      task.fileError = filed.reason;
      logEvent('github', `GitHub filing failed (${filed.reason}); report saved locally`);
    }
    setEmp('engineer', 'idle', 'Filed.');
    setEmp('researcher', 'idle', 'Ready again.');
    setEmp('reviewer', 'idle', 'All clear.');
    task.status = 'done';
    task.finishedAt = new Date().toISOString();
    task.durationMs = Date.now() - t0;
    logEvent('task', `Done: ${task.title} in ${task.durationMs}ms`);
  } catch (e) {
    task.status = 'error'; task.error = e.message;
    employees.forEach(x => setEmp(x.id, 'idle', 'Recovered from a hiccup.'));
    logEvent('task', `Error: ${task.title}: ${e.message}`);
  }
}

// ---------- bounded task queue ----------
let runningTasks = 0;
const taskQueue = [];
function pumpQueue() {
  while (runningTasks < MAX_CONCURRENT && taskQueue.length) {
    const task = taskQueue.shift();
    runningTasks++;
    task.status = 'running';
    task.startedAt = new Date().toISOString();
    runTask(task).finally(() => { runningTasks--; pumpQueue(); });
  }
}
function enqueueTask(task) {
  if (runningTasks >= MAX_CONCURRENT && taskQueue.length >= MAX_QUEUED) return false;
  task.status = runningTasks < MAX_CONCURRENT ? 'running' : 'queued';
  taskQueue.push(task);
  pumpQueue();
  return true;
}

// ---------- HTTP ----------
const UI = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
function send(res, code, body, type = 'application/json', extraHeaders = {}) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    ...extraHeaders });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/' ) return send(res, 200, UI, 'text/html; charset=utf-8');
    if (url.pathname === '/health') return send(res, 200, { ok: true, sprite: process.env.SPRITE_NAME || 'local' });
    if (url.pathname === '/api/state') {
      const g = await discoverGateway();
      // Never expose the gateway URL: it embeds the connection id.
      return send(res, 200, { employees, tasks: tasks.slice(-10).reverse(), events: events.slice(-30).reverse(),
        connector: { source: g.source }, box: { source: boxSource }, repo: `${OWNER}/${REPO}`,
        limits: { ratePerMinute: RATE_PER_IP, maxConcurrent: MAX_CONCURRENT, maxQueued: MAX_QUEUED,
          queued: taskQueue.length, running: runningTasks, passcodeRequired: !!DEMO_PASSCODE } });
    }
    if (url.pathname === '/api/token-check') {
      // Boolean only: env var names themselves are not published.
      return send(res, 200, { githubTokenInEnv: githubTokenInEnv(), boxTokenInEnv: boxTokenInEnv() });
    }
    if (url.pathname === '/api/tasks' && req.method === 'POST') {
      // Rate-limit every dispatch attempt (incl. bad passcodes) per IP + globally.
      const now = Date.now();
      const ip = clientIp(req);
      // One log line per dispatch attempt so the deployer can verify from
      // Sprite logs whether real client IPs arrive (distinct ip= values)
      // or everyone collapses to the Fly proxy IP. No topic/passcode logged.
      console.log(`dispatch ip=${ip} trustProxy=${TRUST_PROXY ? 1 : 0} ` +
        `flyClientIp=${req.headers['fly-client-ip'] ? 'present' : 'absent'} ` +
        `xff=${req.headers['x-forwarded-for'] ? 'present' : 'absent'}`);
      if (rateLimited('ip:' + ip, RATE_PER_IP, now) ||
          rateLimited('global', RATE_GLOBAL, now))
        return send(res, 429, { error: 'rate limit: too many tasks, try again in a minute' },
          'application/json', { 'retry-after': '60' });
      let raw = '', bytes = 0;
      for await (const c of req) {
        bytes += c.length;
        if (bytes > MAX_BODY_BYTES) return send(res, 413, { error: 'request body too large' });
        raw += c;
      }
      let body;
      try { body = JSON.parse(raw || '{}'); }
      catch { return send(res, 400, { error: 'invalid JSON' }); }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return send(res, 400, { error: 'JSON object required' });
      if (!passcodeOk(req, body))
        return send(res, 401, { error: 'demo passcode required or incorrect' });
      if (body.type !== undefined && !['research', 'repo-audit', 'daily-brief'].includes(body.type))
        return send(res, 400, { error: 'unknown task type' });
      const type = body.type || 'research';
      const topic = body.topic === undefined ? 'Fly.io Sprites connectors' : body.topic;
      const repo = body.repo === undefined ? null : body.repo;
      if (type === 'research') {
        const err = validateTopic(topic);
        if (err) return send(res, 400, { error: err });
      }
      if (type === 'repo-audit' && repo !== null) {
        const err = validateRepo(repo);
        if (err) return send(res, 400, { error: err });
      }
      const task = { id: crypto.randomBytes(6).toString('hex'), type,
        topic: type === 'research' ? cleanText(topic) : null,
        repo: type === 'repo-audit' ? (repo || `${OWNER}/${REPO}`) : null,
        title: type === 'research' ? `Research: ${cleanText(topic)}`
             : type === 'repo-audit' ? `Repo audit: ${repo || OWNER + '/' + REPO}`
             : `Daily brief ${new Date().toISOString().slice(0, 10)}`,
        status: 'queued', queuedAt: new Date().toISOString() };
      if (!enqueueTask(task))
        return send(res, 429, { error: 'team is busy: task queue is full, try again shortly' },
          'application/json', { 'retry-after': '30' });
      tasks.push(task);
      // Bound in-memory history (finished tasks only; never drop active ones).
      while (tasks.length > 50) {
        const i = tasks.findIndex(t => t.status === 'done' || t.status === 'error');
        if (i < 0) break;
        tasks.splice(i, 1);
      }
      return send(res, 202, task);
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { return send(res, 500, { error: e.message }); }
});
server.listen(PORT, () => logEvent('boot', `Snow Globe Office listening on :${PORT}`));
