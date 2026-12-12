---

name: campaign-operations
description: Starting, inspecting, stopping or supervising a Conductor campaign. Use when running a campaign, checking its progress, targeting a thread, or setting up supervision.
---

# Campaign operations

- One campaign database per campaign: `CAMPAIGN_DB=.conductor/<name>.db`.
- Target a chat with `T3_THREAD_ID=<thread id>`. Omit it and the driver resumes the latest session in the database.
- Start it detached: `nohup bun run bench/campaign-day.ts --hours 48 --max-plans 20 >> log 2>&1 &`.
- Inspect the database, not the guesses: `sqlite3 <db> "SELECT status, plan_count FROM campaigns ORDER BY created_at DESC LIMIT 1;"`, then the latest plan, its steps, and the runs.
- A blocked step blocks the plan and the campaign plans a repair batch. Do not unstick a step by hand unless its driver is dead.
- Stop: pause the campaign (or `conductor campaign stop <id>`) and kill the driver.
- Supervision: `deploy/com.conductor.campaigns.plist` restarts drivers after a reboot, with one pidfile per database under `.conductor/pids/`.
- Two campaigns must never drive the same thread. If two need the same worktree, run them one after the other.
