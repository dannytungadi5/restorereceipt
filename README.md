# RestoreReceipt

**A backup you have never restored is a rumour.** RestoreReceipt restores backup chunks into a target, checks them against the manifest, and records the result in a JSON receipt. It detects and reports damaged or incomplete restores; it does not repair backup data.

## What the receipt means

The receipt gives a release pipeline a decision it can check:

- **SAFE TO RELEASE** requires a verified result for every manifest chunk, no failed chunks, a fingerprint that matches the control run, every mutation case caught, a validated checker, complete agent handoffs, and a passed code-quality gate.
- **DO NOT RELEASE** means one or more required checks failed. The receipt records failed chunks and the other check results.

The command exits non-zero for **DO NOT RELEASE**, so `node src/main.js run && deploy` stops a release when the restore is not safe.

## Restore and verify

Each manifest chunk is restored to the target, checked against its recorded digest, and recorded in the run log and receipt. A chunk that does not match is reported with its chunk number, table, and status. The restore does not repair the backup.

## The morning report

Every run that produces a decision also writes `runs/&lt;runId&gt;/report.md`. It states the decision first, then the restore time it measured on the fixture, then each failed chunk with the action it needs: restore again from the source copy when the source still matches the manifest, or replace the source copy when it does not.

## Crash recovery

`bash scripts/pull-the-plug.sh` interrupts a restore, resumes from its checkpoint, and checks that completed work is not replayed and that the resumed run matches the control fingerprint.

## Run it

Node 22.18 or later.

`npm ci`, then `npm test`, then `node src/main.js control` for the uninterrupted baseline and its fingerprint, `node src/main.js run` to restore and verify a fixture, `node src/main.js resume` to continue from the last checkpoint, `node src/main.js mutation` to test the verifier against mutations, and `bash scripts/pull-the-plug.sh` for the kill and resume test.

A fresh default fixture contains three planted corruptions and should end in **DO NOT RELEASE**. `fixture/corruptions.md` records what was planted. The mutation test checks twelve additional cases in five forms.

## Night Shift scorecard

1. **Tirion and SonarQube (25 points):** the Tirion-generated checker is validated before use, and the live SonarQube gate and issues are read before a run starts; see `src/tirion.js` and `src/sonar.js`, and run `REQUIRE_SONAR_GATE=1 npm run kill-test`.
2. **Omega (25 points):** the Omega workflow performs chunk restore and verification in checkpointed steps that can resume after interruption; see `src/crew.js` and `src/main.js`, and run `npm run kill-test`.
3. **How the two tools work together (20 points):** SonarQube evidence passes through the Omega audit and the Tirion handoff before a receipt is written, and a release decision is refused when those handoffs are incomplete; see `src/crew.js`, `src/sonar.js` and `src/receipt.js`.
4. **Would a real team leave this running? (20 points):** the receipt blocks release unless every manifest chunk is verified and the integrity, mutation, workflow and code-quality checks pass; see `src/receipt.js`, and run `node src/main.js control` against the planted fixture, which is expected to end in **DO NOT RELEASE** and exit non-zero by design.
5. **Demo video (10 points):** [VIDEO_LINK]

## Evidence

- **SonarQube Cloud:** [main project](https://sonarcloud.io/dashboard?id=dannytungadi5_restorereceipt&branch=main), gate passed on the current main analysis.
- **Six-hour unattended run:** [run #5](https://github.com/dannytungadi5/restorereceipt/actions/runs/51187630798) ran 6 h 07 m across 26 passes on commit `8abe29c`. Read it for duration and restore activity only: those passes ran without the crew path, so their release decisions are not valid evidence of a release.
- **Release evidence:** [CLEAN_PASS_LINK]

The project owner dispatches each run and pays for model calls from an existing prepaid balance; a scheduled trigger can be added with the owner's approval.

## Limits

- The fixture is synthetic. It tests the restore process, not a production database.
- The fingerprint shows whether restored data matches the manifest. It does not prove the manifest itself is correct.
- Restore time is measured on this fixture; it is not a projection for a real dataset.
- The workflow uses one target at a time and does not coordinate concurrent restorers.

## Licence

MIT. See `LICENSE`.
