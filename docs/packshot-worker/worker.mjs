// Packshot worker (Windows server) — Marketing Studio v9.55
// Takes jobs from live_packshot_jobs, has ChatGPT (Codex CLI, signed in with Tar's ChatGPT plan) turn the
// staff photo into a pack shot with Tar's locked rules, uploads the PNG and makes it the OBS picture of the code.
// Run: node worker.mjs   (Node 18+). Settings in config.json next to this file (see config.example.json).
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, rmSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import os from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));
const URL0 = CFG.supabase_url.replace(/\/$/, "");
const KEY = CFG.service_role_key;
const WORKER = CFG.worker_name || os.hostname();
const MAX_PER_DAY = CFG.max_per_day ?? 50;
const IDLE_SEC = CFG.idle_seconds ?? 30;
const TIMEOUT_MIN = CFG.codex_timeout_minutes ?? 8;
const WORK = join(HERE, "work"); mkdirSync(WORK, { recursive: true });
const COUNT_FILE = join(HERE, "count.json");

const RULES = readFileSync(join(HERE, "prompt.txt"), "utf8");

const H = { apikey: KEY, Authorization: "Bearer " + KEY };
const log = (...a) => console.log(new Date().toISOString().slice(0, 19).replace("T", " "), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(fn, body) {
  const r = await fetch(`${URL0}/rest/v1/rpc/${fn}`, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${fn} http ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
function todayCount() {
  const d = new Date().toISOString().slice(0, 10);
  try { const c = JSON.parse(readFileSync(COUNT_FILE, "utf8")); return c.day === d ? c : { day: d, n: 0 }; } catch { return { day: d, n: 0 }; }
}
function bump() { const c = todayCount(); c.n++; writeFileSync(COUNT_FILE, JSON.stringify(c)); }

function runCodex(dir, rawFile, prompt) {
  // CFG.codex_args can override; {RAW} and {PROMPT} are replaced.
  const args = (CFG.codex_args || ["exec", "--skip-git-repo-check", "--full-auto", "-i", "{RAW}", "{PROMPT}"])
    .map((a) => a.replace("{RAW}", rawFile).replace("{PROMPT}", prompt));
  return new Promise((resolve) => {
    const p = spawn(CFG.codex_cmd || "codex", args, { cwd: dir, shell: process.platform === "win32", windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => { out += "\n[timeout]"; try { p.kill(); } catch {} }, TIMEOUT_MIN * 60000);
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}
function findOutput(dir) {
  const want = join(dir, "out.png");
  if (existsSync(want) && statSync(want).size > 5000) return want;
  // fallback: newest image the agent left in the folder (not the input)
  const imgs = readdirSync(dir).filter((f) => /\.(png|webp|jpe?g)$/i.test(f) && !f.startsWith("input")).map((f) => join(dir, f))
    .filter((f) => statSync(f).size > 5000).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return imgs[0] || null;
}

async function doJob(j) {
  const dir = join(WORK, j.id); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const r = await fetch(`${URL0}/storage/v1/object/public/live-overlay/${j.raw_path.split("/").map(encodeURIComponent).join("/")}`);
  if (!r.ok) throw new Error("download photo http " + r.status);
  const rawFile = join(dir, "input" + (extname(j.raw_path) || ".jpg"));
  writeFileSync(rawFile, Buffer.from(await r.arrayBuffer()));
  const prompt = RULES + (j.note ? `\n\nExtra request from the shop for this picture: ${j.note}` : "") +
    `\n\nThe photo is the attached image (${rawFile.split(/[\\/]/).pop()}). Generate the pack shot image, then save the final result in the current folder as out.png (transparent background PNG). Do not ask questions; just do it.`;
  log(`job ${j.code} (${j.id.slice(0, 8)}) attempt ${j.attempts}: running Codex...`);
  const res = await runCodex(dir, rawFile, prompt);
  writeFileSync(join(dir, "codex.log"), res.out);
  const outFile = findOutput(dir);
  if (!outFile) throw new Error("no image from Codex (exit " + res.code + "): " + res.out.slice(-300).replace(/\s+/g, " "));
  const ext = extname(outFile).toLowerCase().replace(".", "") || "png";
  const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
  const path = `${j.session_id}/${j.code.replace(/[^A-Za-z0-9_-]/g, "_")}-pk-${Date.now()}.${ext === "jpeg" ? "jpg" : ext}`;
  const up = await fetch(`${URL0}/storage/v1/object/live-overlay/${path}`, { method: "POST", headers: { ...H, "Content-Type": type, "x-upsert": "false" }, body: readFileSync(outFile) });
  if (!up.ok) throw new Error("upload http " + up.status + ": " + (await up.text()).slice(0, 200));
  await rpc("pack_finish", { p_id: j.id, p_result_path: path, p_error: null });
  bump();
  log(`job ${j.code} done -> ${path}`);
}

log(`packshot worker "${WORKER}" started (max ${MAX_PER_DAY}/day)`);
for (;;) {
  try {
    if (todayCount().n >= MAX_PER_DAY) { await sleep(10 * 60000); continue; }
    const jobs = await rpc("pack_claim", { p_worker: WORKER });
    if (!jobs.length) { await sleep(IDLE_SEC * 1000); continue; }
    const j = jobs[0];
    try { await doJob(j); }
    catch (e) { log(`job ${j.code} failed: ${e.message}`); await rpc("pack_finish", { p_id: j.id, p_result_path: null, p_error: e.message }).catch(() => {}); await sleep(5000); }
  } catch (e) { log("loop error: " + e.message); await sleep(60000); }
}
