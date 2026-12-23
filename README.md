# RestoreReceipt


**A backup you have never restored is a rumour.** RestoreReceipt restores backup chunks into a target, checks them against the manifest, and records the result in a JSON receipt. It reports damaged or incomplete restores; it does not repair backup data.


## What the receipt means


The receipt gives a release pipeline a decision it can check:


- **SAFE TO RELEASE** requires a verified result for every manifest chunk, no failed chunks, a fingerprint that matches the control run, all twelve mutation cases classified with their expected statuses, a validated checker, complete agent handoffs, and a passed code-quality gate.
- **DO NOT RELEASE** means one or more required checks failed. The receipt records failed chunks and the other check results.

The receipt records the checked-out commit, the checker hashes and whether the loaded checker matches the committed file byte for byte, the fixture manifest digest and run seed, and the live Sonar analysis for the pinned project and branch. The README description is `committed checker, validated, byte-identical to the file at this commit`; it does not claim who wrote the checker. Missing or mismatched evidence refuses release.

Handoff and checkpoint hash chains bind each record to the current commit, fixture seed and checker hash. They prove that the recorded chain is internally consistent with that run identity, not that the records are authentic: the hashes are not keyed.

The release decision uses the live Sonar snapshot fetched for the current run or resume. The workflow's auditor and receipt-recorder inputs use the run-start snapshot stored in the checkpointed input, so a changed `checkedAt` or `evidenceHash` on resume does not change the workflow graph.

The command exits non-zero for **DO NOT RELEASE**, so `node src/main.js run && deploy` stops a release when the restore is not safe.


## Restore and verify


Each manifest chunk is restored to the target, checked against its recorded digest, and recorded in the run log and receipt. A chunk that does not match is reported with its chunk number, table, and status. The restore does not repair the backup.

The manifest stores SHA-256 of the original uncompressed UTF-8 bytes emitted as `JSON.stringify(rows)`. Restore decompresses and parses those bytes, writes `JSON.stringify(parsed)` to the target, and the verifier hashes that reserialized JSON. Those bytes match for the generated fixture. Gzip bytes are only the transport format and are not the digest target.


## The morning report


Every run that produces a decision also writes `runs/<runId>/report.md`. It states the decision first, then the restore time measured on the fixture, then each failed chunk and the action it needs: restore again from the source copy when the source still matches the manifest, or replace the source copy when it does not. When a chunk could not be read or decoded, the report includes that refusal evidence.


## Crash recovery


`node src/main.js resume` continues a crew-enabled run from the checkpoint for the same `RUN_ID`. Keep the fixture, checker, seed and checkpoint files. The receipt records `crash.killedAtChunk` as the highest chunk covered by a completed verify batch in the durable checkpoint before resume; it is `null` if the checkpoint contains no verified chunk.

`npm test` includes a crew-mode integration test. It stops a crew run after the verify checkpoint, sends `SIGKILL` to that process, starts a new process with different controlled Sonar snapshot values, resumes, and checks for a **SAFE TO RELEASE** receipt with `killedAtChunk` recorded.

`bash scripts/pull-the-plug.sh` is a separate verification-only test without crew agents. It checks that completed work is not replayed and that control and resumed fingerprints match; it does not make a release decision.


## Run it


Node 22.18 or later. For a crew-enabled release run, configure `MODEL_API_KEY`, `MODEL_ID` and `MODEL_BASE_URL` for the OpenAI-compatible model endpoint. The current Sonar analysis for the checked-out commit must have a passed gate. Run `node src/main.js preflight` first; it prints the latest analysis revision and gate. A mismatch or unavailable gate will refuse release.

For `REGEN_CHECKER=1`, install the Tirion generator and configure its provider. The run tries to generate a checker; if its bytes differ from the committed checker, the committed file is restored and used. `src/generated/check-chunk.js` is tracked and is not ignored by Git.

To reproduce a clean receipt, use one `RUN_ID` for the mutation check and the crew run:

```sh
npm ci
npm test
npm run fixture -- --seed 1 --chunks 40 --out-dir fixture/data
export FIXTURE_SEED=1
export CLEAN_FIXTURE=1
export REQUIRE_SONAR_GATE=1
export RUN_ID=clean-demo
node src/main.js preflight
node src/main.js control
node src/main.js mutation
REGEN_CHECKER=1 ENABLE_CREW_AGENTS=1 node src/main.js run
```

`RUN_ID` must start with a letter or digit and contain only letters, digits, dots, underscores or hyphens, up to 200 characters; its run artifacts are confined to `runs/`. The mutation result and release run must use the same `RUN_ID`; the run refuses if they do not match. `control` records the baseline at `runs/control/fingerprint.json`. The fixture CLI's `--out-dir` and `FIXTURE_DIR` must stay within the current working directory; the command above uses `fixture/data`.

A clean-run example captured from commit `48140b7de31e984fca89c21e2bbed52d2a50b4e5` is in `examples/clean-run-48140b7/receipt.json` and `examples/clean-run-48140b7/report.md`. It records **SAFE TO RELEASE**, 40/40 chunks, and fingerprint `966bed9281605a407a5cfe0cfc89f38037a6bbd11d083d48143cb776abb345fe`. This is a sample from that commit, not the result for a later commit.

When `src/main.js` creates a new fixture without `CLEAN_FIXTURE=1`, it plants three corruptions. A full crew-enabled run then ends in **DO NOT RELEASE**. `fixture/corruptions.md` records the planted cases. The mutation test checks twelve additional cases in five forms.


## Night Shift scorecard


1. **Tirion and SonarQube (25 points):** the receipt records the checker as byte-identical to the file at this commit; the live SonarQube gate and issues are read for each run. See `src/tirion.js` and `src/sonar.js`.
2. **Omega (25 points):** the workflow performs chunk restore and verification in checkpointed steps that can resume after interruption; see `src/crew.js` and `src/main.js`.
3. **How the two tools work together (20 points):** the run-start Sonar evidence and checker handoffs are recorded in the workflow; the release decision uses the current live Sonar snapshot and refuses when required handoffs are incomplete.
4. **Would a real team leave this running? (20 points):** the receipt blocks release unless every manifest chunk is verified and the integrity, mutation, workflow and code-quality checks pass.
5. **Demo video (10 points):** https://youtu.be/hbSZJYxUrqc


## Six-hour run logs

`runs/six-hour-leg-1.log` and `runs/six-hour-leg-2.log` are the two legs of the six-hour unattended run, copied unchanged from the artifacts of [run #5](https://github.com/dannytungadi5/restorereceipt/actions/runs/51187630798) on commit `8abe29c`.

The shift ran as two chained jobs with a three-second gap between them. Leg 1 ran from 2026-12-22T22:34:06Z to 2026-12-23T01:37:47Z and leg 2 from 2026-12-23T01:37:50Z to 2026-12-23T04:41:33Z: 26 passes, 6 h 07 m wall clock. It is two runner processes handing over through the uploaded artifact, not one uninterrupted process. The segment markers inside the logs (segment 1 ends at 01:37:40Z, segment 2 starts at 01:38:27Z) record the script's own boundaries, so they differ from the gap between the jobs. `runs/six-hour-leg-2.log` is the cumulative log: it repeats leg 1's lines and then continues.

## Evidence


- **SonarQube Cloud:** [main project](https://sonarcloud.io/dashboard?id=dannytungadi5_restorereceipt&branch=main). Check that the latest analysis revision matches the commit before using its gate.
- **Six-hour unattended run:** [run #5](https://github.com/dannytungadi5/restorereceipt/actions/runs/51187630798) ran 6 h 07 m across 26 passes on commit `8abe29c`. At that commit, the first pass used the crew path and later passes did not. Read it for duration and restore activity, not as evidence that all 26 passes produced crew release decisions.
- **Current script:** `scripts/night-shift.sh` enables the crew on every pass. `runs/night-shift-smoke.log` is a local 0.035-hour, five-pass smoke run, not the six-hour unattended run.
- **Release run:** [run #17](https://github.com/dannytungadi5/restorereceipt/actions/runs/51355067785) completed the clean demonstration pass on commit `3ec7a0ef553629ee5fe771c1f77cf470fdc6a300`. Both night-shift leg jobs were skipped, so this run does not provide six-hour or inter-leg resume evidence.
- **AI model used besides Tirion:** DeepSeek V4.1 Flash, served through an OpenAI-compatible endpoint.
- **Captured release sample:** run #14 on commit `48140b7de31e984fca89c21e2bbed52d2a50b4e5` produced the receipt and report stored under `examples/clean-run-48140b7/`. Its separate kill check is verification-only; it does not prove crew-mode kill/resume.
