// Packshot worker (Windows server) — Marketing Studio v9.55 (+ thumbnails v9.63, + sale unit v9.67)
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
const KEY = CFG.anon_key;          // public anon key (same as in the app)
const WKEY = CFG.worker_key;        // secret worker key (only its hash is in the database)
const WORKER = CFG.worker_name || os.hostname();
const MAX_PER_DAY = CFG.max_per_day ?? 0;   // 0 = no limit (run until ChatGPT itself says the usage limit is reached)
const LIMIT_PAUSE_MIN = CFG.limit_pause_minutes ?? 30;
const LIMIT_RE = /usage limit|rate.?limit|quota|limit (has been )?reached|hit your .*limit|too many requests|try again (in|later|at)|429/i;
const IDLE_SEC = CFG.idle_seconds ?? 30;
const TIMEOUT_MIN = CFG.codex_timeout_minutes ?? 8;
const WORK = join(HERE, "work"); mkdirSync(WORK, { recursive: true });
const COUNT_FILE = join(HERE, "count.json");
const THUMB_MAX = CFG.thumb_max ?? 360;      // small preview pictures for the app lists (t/<path>), made with thumb.ps1
const TDIR = join(WORK, "_thumbs"); mkdirSync(TDIR, { recursive: true });
const UNIT_MAP = { box: "ກ່ອງ", carton: "ກ່ອງ", case: "ກ່ອງ", bottle: "ຂວດ", tube: "ຫຼອດ", jar: "ກະປຸກ", tub: "ກະປຸກ", pot: "ກະປຸກ",
  bag: "ຖົງ", pouch: "ຖົງ", sachet: "ຊອງ", packet: "ຊອງ", stick: "ແທ່ງ", pencil: "ແທ່ງ", compact: "ຕະຫຼັບ", palette: "ຕະຫຼັບ",
  set: "ຊຸດ", pair: "ຄູ່", sheet: "ແຜ່ນ", mask: "ແຜ່ນ", piece: "ອັນ", item: "ອັນ" };
const UNIT_ASK = "how ONE item that a customer buys is packaged (look at the outer packaging of a single item; if the photo shows several of the same item, describe just one): box, bottle, tube, jar, bag, sachet, stick, compact, set, pair, sheet or piece";
function parseUnit(text) {
  const m = String(text || "").match(/UNIT\s*[:=]\s*([A-Za-z]+)/i);
  return m ? UNIT_MAP[m[1].toLowerCase()] || null : null;
}
const unitSkip = new Set();                  // live_session_products ids ChatGPT could not classify (once per run)
const thumbSkip = new Set();                 // paths that could not be made into a thumbnail (tried once per run)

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
  // the prompt goes in through stdin ("-"), so long text with quotes/newlines is safe on Windows.
  // CFG.codex_args can override; {RAW} is replaced with the photo file.
  const args = (CFG.codex_args || ["exec", "--skip-git-repo-check", "-i", "{RAW}", "-o", "last.txt", "-"])
    .map((a) => a.replace("{RAW}", rawFile));
  return new Promise((resolve) => {
    const p = spawn(CFG.codex_cmd || "codex", args, { cwd: dir, shell: process.platform === "win32", windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    p.stdin.write(prompt); p.stdin.end();
    const t = setTimeout(() => { out += "\n[timeout]"; try { p.kill(); } catch {} }, TIMEOUT_MIN * 60000);
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}
function findOutput(dir) {
  // Codex saves generated images in its own folder (~/.codex/generated_images/...) and, as asked, answers with that path
  try {
    const last = readFileSync(join(dir, "last.txt"), "utf8");
    const m = last.match(/[A-Za-z]:[\\/][^\r\n"]+?\.(png|webp|jpe?g)/i);
    if (m && existsSync(m[0]) && statSync(m[0]).size > 5000) return m[0];
  } catch {}
  const want = join(dir, "out.png");
  if (existsSync(want) && statSync(want).size > 5000) return want;
  return null;
}

// ---- thumbnails: the phone lists load these (about 100 KB) instead of the 1-3 MB originals ----
function runThumb(inFile, outFile) {
  return new Promise((resolve) => {
    const p = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(HERE, "thumb.ps1"), "-In", inFile, "-Out", outFile, "-Max", String(THUMB_MAX)], { windowsHide: true });
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => { try { p.kill(); } catch {} }, 60000);
    p.on("close", (code) => { clearTimeout(t); resolve({ ok: code === 0 && existsSync(outFile) && statSync(outFile).size > 100, out }); });
  });
}
const pubUrl = (path) => `${URL0}/storage/v1/object/public/live-overlay/${path.split("/").map(encodeURIComponent).join("/")}`;
async function makeThumb(path, localFile) {
  const ext = (extname(path).toLowerCase() || ".png").replace(".jpeg", ".jpg");
  if (![".png", ".jpg"].includes(ext)) { thumbSkip.add(path); return false; }   // webp cannot be read by Windows PowerShell
  if (!localFile) {
    const r = await fetch(pubUrl(path));
    if (!r.ok) throw new Error("download http " + r.status);
    localFile = join(TDIR, "in" + ext); writeFileSync(localFile, Buffer.from(await r.arrayBuffer()));
  }
  const outFile = join(TDIR, "out" + ext); rmSync(outFile, { force: true });
  const t = await runThumb(localFile, outFile);
  if (!t.ok) throw new Error("thumb.ps1 failed: " + t.out.slice(-200).replace(/\s+/g, " "));
  const up = await fetch(`${URL0}/storage/v1/object/live-overlay/t/${path}`, { method: "POST", headers: { ...H, "Content-Type": ext === ".jpg" ? "image/jpeg" : "image/png", "x-upsert": "false" }, body: readFileSync(outFile) });
  if (!up.ok && up.status !== 409 && !/exists|duplicate/i.test(await up.text())) throw new Error("thumb upload http " + up.status);
  return true;
}
async function safeThumb(path, localFile) {
  try { return await makeThumb(path, localFile); } catch (e) { thumbSkip.add(path); log(`thumb ${path}: ${e.message}`); return false; }
}
async function thumbBacklog() {
  // when there is no ChatGPT job: make thumbnails for pictures that do not have one yet (old ones, photos uploaded without ChatGPT)
  let todo = [];
  try { todo = (await rpc("pack_thumb_todo_k", { p_key: WKEY, p_limit: 100 })).map((x) => (typeof x === "string" ? x : Object.values(x)[0])); } catch (e) { log("thumb list failed: " + e.message); return 0; }
  todo = todo.filter((p) => p && !thumbSkip.has(p)).slice(0, 10);
  let n = 0; for (const p of todo) if (await safeThumb(p)) n++;
  if (n) log(`thumbnails made: ${n}`);
  return todo.length;
}

// ---- sale unit for older pictures ("1 ກ່ອງ:" on the OBS price tag): ask ChatGPT to look at the picture, no image generation ----
async function unitBacklog() {
  let todo = [];
  try { todo = await rpc("pack_unit_todo_k", { p_key: WKEY, p_limit: 20 }); } catch (e) { log("unit list failed: " + e.message); return 0; }
  const it = (todo || []).find((x) => x && x.id && !unitSkip.has(x.id));
  if (!it) return 0;
  unitSkip.add(it.id);
  const dir = join(WORK, "_unit"); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  try {
    const ext = extname(it.image_path).toLowerCase() || ".png";
    const r = await fetch(pubUrl(it.image_path)); if (!r.ok) throw new Error("download http " + r.status);
    const f = join(dir, "item" + ext); writeFileSync(f, Buffer.from(await r.arrayBuffer()));
    const prompt = `Look at the attached product picture (product name in the shop: ${it.name || "unknown"}). Do NOT generate or edit any image and do not run shell commands. Answer with exactly one line: UNIT: <one word> telling ${UNIT_ASK}.`;
    const res = await runCodex(dir, f, prompt);
    let txt = ""; try { txt = readFileSync(join(dir, "last.txt"), "utf8"); } catch {}
    const unit = parseUnit(txt) || parseUnit(res.out.slice(-400));
    if (!unit) { if (LIMIT_RE.test(res.out)) throw new LimitError("ChatGPT usage limit (unit check)"); log(`unit ${it.id.slice(0, 8)}: no answer`); return 1; }
    await rpc("pack_set_unit_k", { p_key: WKEY, p_lsp_id: it.id, p_unit: unit });
    log(`unit ${it.name || it.id.slice(0, 8)} -> 1 ${unit}`);
  } catch (e) { if (e instanceof LimitError) throw e; log("unit check failed: " + e.message); }
  return 1;
}

async function status(state, message) {
  try { await rpc("pack_status_k", { p_key: WKEY, p_worker: WORKER, p_state: state, p_message: message || null, p_done_today: todayCount().n }); } catch (e) { log("status update failed: " + e.message); }
}
class LimitError extends Error {}

async function doJob(j) {
  const dir = join(WORK, j.id); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const r = await fetch(`${URL0}/storage/v1/object/public/live-overlay/${j.raw_path.split("/").map(encodeURIComponent).join("/")}`);
  if (!r.ok) throw new Error("download photo http " + r.status);
  const rawFile = join(dir, "input" + (extname(j.raw_path) || ".jpg"));
  writeFileSync(rawFile, Buffer.from(await r.arrayBuffer()));
  const prompt = RULES + (j.note ? `\n\nExtra request from the shop for this picture: ${j.note}` : "") +
    "\n\nThe photo is the attached image. Use your image generation tool to create ONE pack shot image from it. Do not run shell commands and do not try to save or copy files yourself. Even if some small detail is not perfect, keep the generated image: the shop staff will review it. When the image is generated, your final answer must be exactly two lines: line 1 = ONLY the full file path of the generated image file; line 2 = UNIT: <one word> telling " + UNIT_ASK + ".";
  log(`job ${j.code} (${j.id.slice(0, 8)}) attempt ${j.attempts}: running Codex...`);
  const res = await runCodex(dir, rawFile, prompt);
  writeFileSync(join(dir, "codex.log"), res.out);
  const outFile = findOutput(dir);
  if (!outFile) {
    const tail = res.out.slice(-600).replace(/\s+/g, " ");
    if (LIMIT_RE.test(res.out)) throw new LimitError("ChatGPT usage limit: " + tail.slice(-300));
    throw new Error("no image from Codex (exit " + res.code + "): " + tail.slice(-300));
  }
  const ext = extname(outFile).toLowerCase().replace(".", "") || "png";
  const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
  const path = `${j.session_id}/${j.code.replace(/[^A-Za-z0-9_-]/g, "_")}-pk-${Date.now()}.${ext === "jpeg" ? "jpg" : ext}`;
  const up = await fetch(`${URL0}/storage/v1/object/live-overlay/${path}`, { method: "POST", headers: { ...H, "Content-Type": type, "x-upsert": "false" }, body: readFileSync(outFile) });
  if (!up.ok) throw new Error("upload http " + up.status + ": " + (await up.text()).slice(0, 200));
  let unit = null; try { unit = parseUnit(readFileSync(join(dir, "last.txt"), "utf8")); } catch {}
  await rpc("pack_finish_k", { p_key: WKEY, p_id: j.id, p_result_path: path, p_error: null, p_unit: unit });
  bump();
  await safeThumb(path, outFile);                 // small preview of the pack shot
  if (/\.(png|jpe?g)$/i.test(j.raw_path)) await safeThumb(j.raw_path, rawFile);   // and of the staff photo
  log(`job ${j.code} done -> ${path}${unit ? " (1 " + unit + ")" : ""}`);
  await status("ok", null);
}

log(`packshot worker "${WORKER}" started (${MAX_PER_DAY > 0 ? "max " + MAX_PER_DAY + "/day" : "no daily limit"})`);
await status("ok", "started");
for (;;) {
  try {
    if (MAX_PER_DAY > 0 && todayCount().n >= MAX_PER_DAY) { await status("cap", "daily cap " + MAX_PER_DAY + " reached"); await sleep(10 * 60000); continue; }
    const jobs = await rpc("pack_claim_k", { p_key: WKEY, p_worker: WORKER });
    if (!jobs.length) {
      let busy = await thumbBacklog();
      if (!busy) {
        try { busy = await unitBacklog(); }
        catch (e) { if (e instanceof LimitError) { await status("limit", e.message); await sleep(LIMIT_PAUSE_MIN * 60000); continue; } throw e; }
      }
      await sleep(busy ? 1000 : IDLE_SEC * 1000); continue;
    }
    const j = jobs[0];
    try { await doJob(j); }
    catch (e) {
      if (e instanceof LimitError) { // not the job's fault: give it back, report, wait, then try again
        log(`ChatGPT limit reached after ${todayCount().n} pictures today; pausing ${LIMIT_PAUSE_MIN} min`);
        await rpc("pack_release_k", { p_key: WKEY, p_id: j.id, p_error: e.message }).catch(() => {});
        await status("limit", e.message);
        await sleep(LIMIT_PAUSE_MIN * 60000);
        continue;
      }
      log(`job ${j.code} failed: ${e.message}`); await rpc("pack_finish_k", { p_key: WKEY, p_id: j.id, p_result_path: null, p_error: e.message }).catch(() => {}); await sleep(5000); }
  } catch (e) { log("loop error: " + e.message); await sleep(60000); }
}
