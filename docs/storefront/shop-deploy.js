// shop-deploy.js (2026-11-18) -- deploys the storefront zip to Cloudflare Pages project "sykhaishoponline" (Direct Upload).
// Usage (via bridge):  /run?script=shop-deploy&port=9999            -> deploy C:\n8n-data\deploy\shop.zip to PRODUCTION
//                      /run?script=shop-deploy&port=9999&mode=check -> dry run: checks token, project, production branch, zip. Deploys NOTHING.
// 2026-12-22 (Claude, order L00787 fix; LIVE_FILES hash of checkout.html = v1.37 -> patch makes v1.38) NEW MODES (all manual, same bridge call, port=9999):
//   mode=build    -> downloads the 8 LIVE site files (hash-checked against what was analysed), patches checkout.html with shop-patch-checkout.js
//                    (v1.37) and writes the result to C:\n8n-data\deploy\site-built. Deploys NOTHING.
//   mode=preview  -> deploys site-built to a PREVIEW branch (not production): live site untouched; prints the preview URL.
//   mode=promote  -> deploys site-built to PRODUCTION (remembers the previous production deployment id for rollback).
//   mode=rollback -> rolls production back to the deployment that was live before the last promote.
// Only runs when called on purpose (never scheduled). Claude asks Tar for an explicit "yes" before every real deploy.
// Secrets: read from C:\n8n-data\cloudflare.env (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID). Never printed, never logged.
// Steps: read env -> API check (project + production branch) -> unzip -> install wrangler once -> wrangler pages deploy
//        -> confirm the newest deployment is PRODUCTION -> compare live festival-theme.js hash (or store.html version) with the zip.
// Exit 0 = ok, 1 = error. stdout = one JSON line.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const DIR = 'C:\\n8n-data';
const ENV_FILE = path.join(DIR, 'cloudflare.env');
const DEPLOY_DIR = path.join(DIR, 'deploy');
const ZIP = path.join(DEPLOY_DIR, 'shop.zip');
const WORK = path.join(DEPLOY_DIR, 'site');
const HISTORY = path.join(DEPLOY_DIR, 'history');
const CLI_DIR = path.join(DIR, 'wrangler-cli');
const WRANGLER = path.join(CLI_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const PROJECT = 'sykhaishoponline';
const LIVE = 'https://shop.touktashop.online/';
const LOG = path.join(DIR, 'shop-deploy-last.json');
const BUILT = path.join(DEPLOY_DIR, 'site-built');
const PREV_PROD = path.join(DEPLOY_DIR, 'last-production-before.json');
const PATCH_FILE = path.join(DIR, 'shop-patch-checkout.js');
// the 8 files of the live site (found by crawling on 2026-12-22) and the first 10 hex chars of their SHA-1 at that time
const LIVE_FILES = { 'index.html': 'e5505201eb', 'store.html': 'fb9a64445d', 'checkout.html': 'c0ceafeb64', 'links.html': '043eec70ce',
  'orders.html': '79387ae4f0', 'chat.html': '45860d5ced', 'festival-theme.js': 'b7c88ad722', 'festival-thatluang.jpg': '77822fa3cb' };
const PREVIEW_BRANCH = 'preview-v138';

const mode = process.argv[3] || '';
const out = { status: 'error', when: new Date().toISOString(), mode: mode || 'deploy', steps: [] };
let SECRET = '';

function redact(s) { s = String(s == null ? '' : s); return SECRET ? s.split(SECRET).join('***') : s; }
function step(name, extra) { out.steps.push(Object.assign({ name }, extra || {})); }
function fail(code, detail) { const e = new Error(code); e.detail = detail; throw e; }

function readEnv() {
  if (!fs.existsSync(ENV_FILE)) fail('ENV_MISSING', 'ບໍ່ພົບໄຟລ໌ ' + ENV_FILE + ' (ກວດວ່າບໍ່ໄດ້ເປັນ cloudflare.env.txt)');
  const kv = {};
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) kv[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  if (!kv.CLOUDFLARE_API_TOKEN || !kv.CLOUDFLARE_ACCOUNT_ID) fail('ENV_INCOMPLETE', 'cloudflare.env ຕ້ອງມີທັງ CLOUDFLARE_API_TOKEN ແລະ CLOUDFLARE_ACCOUNT_ID');
  if (!/^[0-9a-f]{32}$/i.test(kv.CLOUDFLARE_ACCOUNT_ID)) fail('ENV_BAD_ACCOUNT_ID', 'Account ID ຕ້ອງເປັນ 32 ຕົວ (0-9, a-f)');
  SECRET = kv.CLOUDFLARE_API_TOKEN;
  return kv;
}

async function cf(env, method, p) {
  const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + env.CLOUDFLARE_ACCOUNT_ID + p, {
    method, headers: { Authorization: 'Bearer ' + env.CLOUDFLARE_API_TOKEN, 'Content-Type': 'application/json' },
  });
  let j = null; try { j = await r.json(); } catch (e) {}
  if (r.status === 401 || r.status === 403) fail('TOKEN_REJECTED', 'HTTP ' + r.status + ' ' + redact(JSON.stringify(j && j.errors || '')).slice(0, 200));
  if (!r.ok || !j || j.success === false) fail('CF_API_ERROR', 'HTTP ' + r.status + ' ' + redact(JSON.stringify(j && j.errors || '')).slice(0, 200));
  return j.result;
}

function run(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, Object.assign({ maxBuffer: 1024 * 1024 * 20, windowsHide: true }, opts || {}), (err, stdout, stderr) =>
      resolve({ err, stdout: redact(stdout), stderr: redact(stderr) }));
  });
}

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {} }

function findSiteRoot(dir) {
  // zip may contain the files directly, or inside ONE top-level folder
  if (fs.existsSync(path.join(dir, 'store.html'))) return dir;
  const subs = fs.readdirSync(dir).filter((n) => fs.statSync(path.join(dir, n)).isDirectory());
  if (subs.length === 1 && fs.existsSync(path.join(dir, subs[0], 'store.html'))) return path.join(dir, subs[0]);
  return null;
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

async function buildSite() {
  // 1. download the live files and make sure they are exactly what the patch was written for
  rmrf(BUILT); fs.mkdirSync(BUILT, { recursive: true });
  const got = {};
  for (const name of Object.keys(LIVE_FILES)) {
    const r = await fetch(LIVE + name + '?cb=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) fail('LIVE_FILE_MISSING', name + ' HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const h = sha1(buf).slice(0, 10);
    got[name] = { bytes: buf.length, sha1: h, expected: LIVE_FILES[name] };
    if (h !== LIVE_FILES[name]) fail('LIVE_CHANGED', name + ' is not the version that was analysed (got ' + h + ', expected ' + LIVE_FILES[name] + ') - nothing built');
    fs.writeFileSync(path.join(BUILT, name), buf);
  }
  step('live_files_ok', { count: Object.keys(got).length });
  // 2. patch checkout.html
  if (!fs.existsSync(PATCH_FILE)) fail('PATCH_MISSING', PATCH_FILE);
  delete require.cache[require.resolve(PATCH_FILE)];
  const patch = require(PATCH_FILE);
  const html = fs.readFileSync(path.join(BUILT, 'checkout.html'), 'utf8');
  const res = patch(html);
  if (!res || !res.html || res.html === html) fail('PATCH_NO_CHANGE', 'patch returned nothing');
  // syntax check of every inline script block of the patched page (a syntax error would break the whole checkout)
  const blocks = [...res.html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  blocks.forEach((b, i) => { try { new Function('return (async()=>{' + b + '\n})'); } catch (e) { fail('PATCHED_SYNTAX_ERROR', 'script block ' + i + ': ' + e.message); } });
  if (blocks.length < 2) fail('PATCHED_SYNTAX_ERROR', 'expected at least 2 inline script blocks, got ' + blocks.length);
  fs.writeFileSync(path.join(BUILT, 'checkout.html'), res.html, 'utf8');
  step('patched', { report: res.report });
  // 3. manifest (sha256 of what will be deployed)
  const manifest = {};
  for (const name of Object.keys(LIVE_FILES)) manifest[name] = sha(fs.readFileSync(path.join(BUILT, name))).slice(0, 16);
  fs.writeFileSync(path.join(DEPLOY_DIR, 'site-built-manifest.json'), JSON.stringify(manifest, null, 1));
  out.built = { files: Object.keys(manifest), checkout_bytes: fs.statSync(path.join(BUILT, 'checkout.html')).size, manifest };
}

async function ensureWrangler() {
  if (fs.existsSync(WRANGLER)) return;
  fs.mkdirSync(CLI_DIR, { recursive: true });
  const inst = await run('cmd.exe', ['/c', 'npm', 'install', 'wrangler@4', '--prefix', CLI_DIR, '--no-audit', '--no-fund'], { timeout: 8 * 60 * 1000 });
  if (inst.err || !fs.existsSync(WRANGLER)) fail('WRANGLER_INSTALL_FAILED', (inst.stderr || inst.stdout || '').slice(-400));
  step('wrangler_installed');
}

async function deploySite(env, proj, prodBranch, mode) {
  if (!fs.existsSync(path.join(BUILT, 'checkout.html')) || !fs.existsSync(path.join(BUILT, 'store.html'))) fail('NOT_BUILT', 'run mode=build first');
  for (const name of Object.keys(LIVE_FILES)) if (!fs.existsSync(path.join(BUILT, name))) fail('BUILT_INCOMPLETE', name);
  await ensureWrangler();
  const isProd = mode === 'promote';
  const branch = isProd ? prodBranch : PREVIEW_BRANCH;
  if (isProd) {
    const prev = proj.canonical_deployment && proj.canonical_deployment.id;
    if (!prev) fail('NO_PREVIOUS_PRODUCTION', 'cannot find the current production deployment id - refusing to deploy without a rollback target');
    fs.writeFileSync(PREV_PROD, JSON.stringify({ id: prev, saved_at: new Date().toISOString() }));
    out.previous_production = prev;
  }
  const q = isProd ? '?env=production&per_page=1' : '?env=preview&per_page=1';
  const before = await cf(env, 'GET', '/pages/projects/' + PROJECT + '/deployments' + q);
  const beforeId = before && before[0] && before[0].id;
  const msg = 'claude-' + mode + ' v1.38 ' + new Date().toISOString();
  const d = await run('node', [WRANGLER, 'pages', 'deploy', BUILT, '--project-name', PROJECT, '--branch', branch, '--commit-dirty=true', '--commit-message', msg],
    { timeout: 10 * 60 * 1000, cwd: DEPLOY_DIR, env: Object.assign({}, process.env, { CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1' }) });
  out.wrangler_tail = (d.stdout + '\n' + d.stderr).trim().slice(-600);
  if (d.err) fail('WRANGLER_DEPLOY_FAILED', out.wrangler_tail);
  step('wrangler_done');
  await sleep(2500);
  const after = await cf(env, 'GET', '/pages/projects/' + PROJECT + '/deployments' + q);
  const dep = after && after[0];
  if (!dep || dep.id === beforeId) fail('NO_NEW_DEPLOYMENT', 'no new deployment seen');
  if (dep.environment !== (isProd ? 'production' : 'preview')) fail('WRONG_ENVIRONMENT', 'deployed to ' + dep.environment);
  out.deployment = { id: dep.id, environment: dep.environment, url: dep.url, stage: dep.latest_stage && dep.latest_stage.name + ':' + dep.latest_stage.status };
  step(isProd ? 'production_ok' : 'preview_ok');
  if (!isProd) { out.preview_url = dep.url; out.preview_alias = 'https://' + PREVIEW_BRANCH + '.' + PROJECT + '.pages.dev'; out.status = 'ok'; return; }
  const want = sha(fs.readFileSync(path.join(BUILT, 'checkout.html')));
  let matched = false, lastHash = null;
  for (let i = 0; i < 12 && !matched; i++) {
    try {
      const r = await fetch(LIVE + 'checkout.html?cb=' + Date.now(), { cache: 'no-store' });
      const buf = Buffer.from(await r.arrayBuffer());
      lastHash = sha(buf).slice(0, 12);
      matched = r.ok && sha(buf) === want;
    } catch (e) {}
    if (!matched) await sleep(6000);
  }
  out.live_check = { file: 'checkout.html', matched, want: want.slice(0, 12), got: lastHash };
  if (!matched) fail('LIVE_MISMATCH', 'the live site is not the new version yet (maybe cache) - check again, or run mode=rollback');
  try { fs.mkdirSync(HISTORY, { recursive: true }); fs.cpSync(BUILT, path.join(HISTORY, 'site-v138-' + new Date().toISOString().replace(/[:.]/g, '-')), { recursive: true }); } catch (e) {}
  out.status = 'ok';
}

async function rollbackProd(env) {
  if (!fs.existsSync(PREV_PROD)) fail('NO_ROLLBACK_TARGET', PREV_PROD);
  const prev = JSON.parse(fs.readFileSync(PREV_PROD, 'utf8'));
  if (!prev.id) fail('NO_ROLLBACK_TARGET', 'empty id');
  const r = await cf(env, 'POST', '/pages/projects/' + PROJECT + '/deployments/' + prev.id + '/rollback');
  out.rollback = { to: prev.id, result_env: r && r.environment, stage: r && r.latest_stage && r.latest_stage.name + ':' + r.latest_stage.status };
  step('rolled_back');
  await sleep(6000);
  const rr = await fetch(LIVE + 'checkout.html?cb=' + Date.now(), { cache: 'no-store' });
  out.live_checkout_sha1 = sha1(Buffer.from(await rr.arrayBuffer())).slice(0, 10);
  out.status = 'ok';
}

(async () => {
  const main = async () => {
    const env = readEnv();
    step('env_ok');

    // 1. project + production branch (also proves the token works and has Pages access)
    const proj = await cf(env, 'GET', '/pages/projects/' + PROJECT);
    const prodBranch = proj.production_branch || 'main';
    out.project = { name: proj.name, production_branch: prodBranch, domains: proj.domains, source: proj.source ? 'git' : 'direct_upload' };
    if (proj.source) fail('PROJECT_IS_GIT_CONNECTED', 'ໂປຣເຈັກນີ້ເຊື່ອມກັບ Git — direct upload ໃຊ້ບໍ່ໄດ້');
    step('project_ok', { production_branch: prodBranch });

    if (mode === 'build') { await buildSite(); out.status = 'ok'; return; }
    if (mode === 'preview' || mode === 'promote') { await deploySite(env, proj, prodBranch, mode); return; }
    if (mode === 'rollback') { await rollbackProd(env); return; }

    const haveZip = fs.existsSync(ZIP);
    const haveCli = fs.existsSync(WRANGLER);
    out.zip = haveZip ? { bytes: fs.statSync(ZIP).size, mtime: fs.statSync(ZIP).mtime.toISOString() } : null;
    out.wrangler_installed = haveCli;
    if (mode === 'check') { out.status = 'ok'; out.note = 'check only — nothing deployed'; return; }
    if (!haveZip) fail('ZIP_MISSING', ZIP);

    // 2. unzip
    rmrf(WORK); fs.mkdirSync(WORK, { recursive: true });
    const ex = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      "Expand-Archive -LiteralPath '" + ZIP + "' -DestinationPath '" + WORK + "' -Force"], { timeout: 120000 });
    if (ex.err) fail('UNZIP_FAILED', (ex.stderr || ex.err.message).slice(0, 300));
    const root = findSiteRoot(WORK);
    if (!root) fail('ZIP_LAYOUT', 'ບໍ່ພົບ store.html ໃນ zip');
    for (const f of ['store.html', 'checkout.html', 'index.html']) if (!fs.existsSync(path.join(root, f))) fail('ZIP_INCOMPLETE', 'ຂາດໄຟລ໌ ' + f);
    const files = fs.readdirSync(root);
    out.files = files;
    step('unzipped', { count: files.length });

    // 3. wrangler (installed once, kept in C:\n8n-data\wrangler-cli)
    if (!fs.existsSync(WRANGLER)) {
      fs.mkdirSync(CLI_DIR, { recursive: true });
      const inst = await run('cmd.exe', ['/c', 'npm', 'install', 'wrangler@4', '--prefix', CLI_DIR, '--no-audit', '--no-fund'], { timeout: 8 * 60 * 1000 });
      if (inst.err || !fs.existsSync(WRANGLER)) fail('WRANGLER_INSTALL_FAILED', (inst.stderr || inst.stdout || '').slice(-400));
      step('wrangler_installed');
    }

    // 4. deploy to production
    const before = await cf(env, 'GET', '/pages/projects/' + PROJECT + '/deployments?per_page=1');
    const beforeId = before && before[0] && before[0].id;
    const msg = 'claude-deploy ' + new Date().toISOString();
    const d = await run('node', [WRANGLER, 'pages', 'deploy', root, '--project-name', PROJECT, '--branch', prodBranch, '--commit-dirty=true', '--commit-message', msg],
      { timeout: 10 * 60 * 1000, cwd: DEPLOY_DIR, env: Object.assign({}, process.env, { CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1' }) });
    out.wrangler_tail = (d.stdout + '\n' + d.stderr).trim().slice(-600);
    if (d.err) fail('WRANGLER_DEPLOY_FAILED', out.wrangler_tail);
    step('wrangler_done');

    // 5. confirm newest deployment is PRODUCTION
    await sleep(2000);
    const after = await cf(env, 'GET', '/pages/projects/' + PROJECT + '/deployments?per_page=1');
    const dep = after && after[0];
    if (!dep || dep.id === beforeId) fail('NO_NEW_DEPLOYMENT', 'ບໍ່ເຫັນ deployment ໃໝ່');
    out.deployment = { id: dep.id, environment: dep.environment, url: dep.url, stage: dep.latest_stage && dep.latest_stage.name + ':' + dep.latest_stage.status };
    if (dep.environment !== 'production') fail('NOT_PRODUCTION', 'deploy ຂຶ້ນ ' + dep.environment + ' ບໍ່ແມ່ນ production');
    step('production_ok');

    // 6. compare live file with zip (festival-theme.js if present, else store.html)
    const probe = fs.existsSync(path.join(root, 'festival-theme.js')) ? 'festival-theme.js' : 'store.html';
    const want = sha(fs.readFileSync(path.join(root, probe)));
    let matched = false, lastHash = null;
    for (let i = 0; i < 10 && !matched; i++) {
      try {
        const r = await fetch(LIVE + probe + '?cb=' + Date.now(), { cache: 'no-store' });
        const buf = Buffer.from(await r.arrayBuffer());
        lastHash = sha(buf).slice(0, 12);
        matched = r.ok && sha(buf) === want;
      } catch (e) {}
      if (!matched) await sleep(6000);
    }
    out.live_check = { file: probe, matched, want: want.slice(0, 12), got: lastHash };
    if (!matched) fail('LIVE_MISMATCH', 'ເວັບຈິງຍັງບໍ່ເປັນເວີຊັນໃໝ່ (ອາດຍັງ cache) — ລອງກວດອີກຄັ້ງ');

    // keep a copy of what was deployed
    try { fs.mkdirSync(HISTORY, { recursive: true }); fs.copyFileSync(ZIP, path.join(HISTORY, 'shop-' + new Date().toISOString().replace(/[:.]/g, '-') + '.zip')); } catch (e) {}
    out.status = 'ok';
  };
  try { await main(); } catch (e) {
    out.status = 'error';
    out.error = e.message; if (e.detail) out.detail = redact(e.detail);
    if (!e.detail && e.message) out.detail = redact(e.stack || '').slice(0, 300);
  }
  try { fs.writeFileSync(LOG, JSON.stringify(out, null, 1)); } catch (e) {}
  console.log(redact(JSON.stringify(out)));
  // Node 24 on Windows can crash (UV_HANDLE_CLOSING assertion) when process.exit() runs while fetch sockets are still closing,
  // which turned a good run into exit!=0. Let the process end by itself instead.
  process.exitCode = out.status === 'ok' ? 0 : 1;
})();
