# Packshot worker (Windows server)

Turns staff photos uploaded in Marketing Studio (🎬 ຮູບໃນ Live → 📷 ຮູບຖ່າຍ → ✨ ChatGPT) into pack shots with ChatGPT (Codex CLI on Tar's ChatGPT plan, no API cost) and sets them as the OBS picture of the code.

## Setup (once)
1. Node.js 18+ and Codex CLI installed, `codex login` done with Tar's ChatGPT account.
2. Copy this folder to the server, e.g. `C:\packshot-worker`.
3. `config.json` holds the public anon key and a worker key (only its sha256 is in table packshot_worker_keys; RPCs pack_claim_k / pack_finish_k check it). Results are uploaded with the anon key (bucket live-overlay allows image inserts).
4. Test one job by hand: upload one photo in Marketing Studio, then run `node worker.mjs` and watch the log. Each job keeps its files and `codex.log` in `work\<job id>\`.
5. Codex saves the generated image in ~/.codex/generated_images and answers with its path (last.txt, `-o`); the worker uploads that file. Sandbox stays read-only. Tested 2026-12-10 on the server: ~90 s per picture.
6. Start `run.bat` (or put it in Task Scheduler "At log on") so it keeps running.

## Rules
`prompt.txt` holds Tar's locked pack-shot rules (from his ChatGPT chat). Edit it there; the job note (🔁 ເຮັດໃໝ່) is appended per job.

## Limits
`max_per_day` 0 = no daily cap (default; Tar 2026-12-10): the worker runs until Codex answers with a usage-limit message, then gives the job back (pack_release_k), reports state "limit" (pack_status_k → packshot_worker_status, shown in the app ✨ tab) and retries every `limit_pause_minutes` (30). `count.json` keeps today's count. Failed jobs go back to waiting and are retried up to 3 attempts, then marked failed.
