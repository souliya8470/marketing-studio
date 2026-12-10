# Packshot worker (Windows server)

Turns staff photos uploaded in Marketing Studio (🎬 ຮູບໃນ Live → 📷 ຮູບຖ່າຍ → ✨ ChatGPT) into pack shots with ChatGPT (Codex CLI on Tar's ChatGPT plan, no API cost) and sets them as the OBS picture of the code.

## Setup (once)
1. Node.js 18+ and Codex CLI installed, `codex login` done with Tar's ChatGPT account.
2. Copy this folder to the server, e.g. `C:\packshot-worker`.
3. Copy `config.example.json` to `config.json` and paste the Supabase service role key (keep it only on the server).
4. Test one job by hand: upload one photo in Marketing Studio, then run `node worker.mjs` and watch the log. Each job keeps its files and `codex.log` in `work\<job id>\`.
5. If Codex needs other flags for image generation, change `codex_args` in `config.json` ({RAW} = photo file, {PROMPT} = text). The worker accepts `out.png`, or else the newest image Codex leaves in the job folder.
6. Start `run.bat` (or put it in Task Scheduler "At log on") so it keeps running.

## Rules
`prompt.txt` holds Tar's locked pack-shot rules (from his ChatGPT chat). Edit it there; the job note (🔁 ເຮັດໃໝ່) is appended per job.

## Limits
`max_per_day` (default 50) protects the ChatGPT plan quota; `count.json` keeps today's count. Failed jobs go back to waiting and are retried up to 3 attempts, then marked failed.
