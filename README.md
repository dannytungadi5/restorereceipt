# RestoreReceipt


**A backup you have never restored is a rumour.** RestoreReceipt restores backup chunks into a target, checks them against the manifest, and records the result in a JSON receipt. It detects and reports damaged or incomplete restores; it does not repair backup data.


## What the receipt means


The receipt gives a release pipeline a decision it can check:


- **SAFE TO RELEASE** requires a verified result for every manifest chunk, no failed chunks, a fingerprint that matches the control run, every mutation case caught with its expected status, a validated checker, complete agent handoffs, and a passed code-quality gate.
- **DO NOT RELEASE** means one or more required checks failed. The receipt records failed chunks and the other check results.

The receipt records the checked-out commit, the checker hashes and whether they match the file committed at that SHA, the fixture manifest digest and run seed, and the Sonar analysis for the pinned project and branch. It records a `committed checker, validated, byte-identical to the file at this commit`; that comparison says nothing about who wrote it. The fixture manifest is re-derived from the run seed and compared before work starts; Sonar's analysis revision must equal the checked-out commit. Missing or mismatched evidence refuses release.

Handoff and checkpoint hash chains bind each record to the current commit, fixture seed and checker hash. They prove that the recorded chain is internally consistent with that run identity, not that the records are authentic: the hashes are not keyed.


The command exits non-zero for **DO NOT RELEASE**, so `node src/main.js run && deploy` stops a release when the restore is not safe.


## Restore and verify


Each manifest chunk is restored to the target, checked against its recorded digest, and recorded in the run log and receipt. A chunk that does not match is reported with its chunk number, table, and status. The restore does not repair the backup.

The manifest stores SHA-256 of the original uncompressed UTF-8 bytes emitted as `JSON.stringify(rows)`. Restore decompresses and parses those bytes, writes `JSON.stringify(parsed)` to the target, and the verifier hashes that reserialized JSON. Those bytes match for the generated fixture. Gzip bytes are only the transport format and are not the digest target.


## The morning report


Every run that produces a decision also writes `runs/&lt;runId&gt;/report.md`. It states the decision first, then the restore time it measured on the fixture, then each failed chunk with the action it needs: restore again from the source copy when the source still matches the manifest, or replace the source copy when it does not. When a chunk could not be read or decoded, the report includes that refusal evidence.


## Crash recovery


`bash scripts/pull-the-plug.sh` interrupts a restore, resumes from its checkpoint, and checks that completed work is not replayed and that the resumed run matches the control fingerprint. It prints both fingerprints and a `PASS` line when they match. This verification-only test does not make a release decision.

`killedAtChunk` in a resumed receipt is the highest chunk covered by a completed verify batch in the durable checkpoint before resume; it is `null` if the checkpoint contains no verified chunk.


## Run it


Node 22.18 or later.

`npm ci`, then `npm test`, then `node src/main.js control` for the uninterrupted baseline and its fingerprint, `node src/main.js run` to restore and verify a fixture (without the registered crew it ends in `VERIFICATION ONLY` and makes no release decision), `ENABLE_CREW_AGENTS=1 node src/main.js run` for a crew-enabled run that can make a release decision when the checker and required gate evidence are available, `node src/main.js resume` to continue from the last checkpoint, `node src/main.js mutation` to test the verifier against mutations, and `bash scripts/pull-the-plug.sh` for the kill/resume test, which compares control and resumed fingerprints in verification-only mode and prints `PASS` without a receipt. Use `npm run fixture -- --seed 1 --chunks 40 --out-dir fixture/data` to generate the fixture and manifest.

A fresh default fixture contains three planted corruptions. A full run with the registered crew enabled and the required checker and gate evidence should end in **DO NOT RELEASE**; without the crew, it is verification-only and makes no release decision. `fixture/corruptions.md` records what was planted. The mutation test checks twelve additional cases in five forms.


## Night Shift scorecard


1. **Tirion and SonarQube (25 points):** the receipt says `committed checker, validated, byte-identical to the file at this commit`, and the live SonarQube gate and issues are read for each run; use `node src/main.js preflight` to inspect the live gate separately; see `src/tirion.js` and `src/sonar.js`.
2. **Omega (25 points):** the workflow performs chunk restore and verification in checkpointed steps that can resume after interruption; see `src/crew.js` and `src/main.js`, and run `npm run kill-test`.
3. **How the two tools work together (20 points):** SonarQube evidence is passed through the workflow handoffs before the receipt records their completion; the release decision is refused when those handoffs are incomplete; see `src/crew.js`, `src/sonar.js` and `src/receipt.js`.
4. **Would a real team leave this running? (20 points):** the receipt blocks release unless every manifest chunk is verified and the integrity, mutation, workflow and code-quality checks pass; see `src/receipt.js`. `node src/main.js control` records the baseline fingerprint, prints **CONTROL BASELINE RECORDED**, and exits 0 on the planted fixture. A full crew-enabled run with the required checker and gate evidence produces **DO NOT RELEASE** for that damaged fixture and exits non-zero.
5. **Demo video (10 points):** [VIDEO_LINK]


## Evidence


- **SonarQube Cloud:** [main project](https://sonarcloud.io/dashboard?id=dannytungadi5_restorereceipt&branch=main), gate passed on the current main analysis.
- **Six-hour unattended run:** [run #5](https://github.com/dannytungadi5/restorereceipt/actions/runs/51187630798) ran 6 h 07 m across 26 passes on commit `8abe29c`. Read it for duration and restore activity only: those passes ran without the crew path, so their release decisions are not valid evidence of a release.
- **Release evidence:** [run #13](https://github.com/dannytungadi5/restorereceipt/actions/runs/51336573687) on commit `20425d6f8fb2b6809b6e04d65dbda68b66f6cbc4`. Its clean-pass CI path skips both shift-leg jobs, so it does not prove inter-leg resume.
