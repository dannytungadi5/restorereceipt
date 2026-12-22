# RestoreReceipt

**A backup you have never restored is a rumour. RestoreReceipt turns it into a receipt.**

RestoreReceipt restores a backup, verifies every chunk against the record taken when the
backup was made, and hands back a machine-readable release decision. It is not a triage tool
and it does not fix anything. It proves.

```
$ node src/main.js control
fingerprint 61a1a643471280746e3b427bc6087deb9d9c5eed160c49c3db2d3124ca8f7d4f
chunks 37/40 ok, 3 failed
receipt runs/control/receipt.json
DO NOT RELEASE
- chunk 12 (items) drifted
- chunk 27 (payments) short
- chunk 33 (payments) corrupt
$ echo $?
1
```

## Why a decision, not a report

A nightly restore that ends in "here is what I found" leaves the release to a human reading a
log at 7am. RestoreReceipt ends in one of two answers, and the answer is a file a pipeline can
gate on:

- **SAFE TO RELEASE** when every chunk matches the record, the fingerprint matches an
  uninterrupted control run, the mutation set was fully caught, and the code quality gate on
  the data path passed.
- **DO NOT RELEASE** otherwise, with the exact chunk and table that failed.

The command exits non-zero on DO NOT RELEASE, so `node src/main.js run && deploy` does the
right thing without anyone reading prose.

## The crew

Three roles, one workflow:

| Role | What it does |
| --- | --- |
| **Restorer** | Restores one chunk at a time into the target store, throttled by real work: decompress, parse, write, checkpoint. |
| **Verifier** | Hashes the restored chunk, compares it with the manifest, and judges it `ok`, `corrupt`, `short` or `drifted`. |
| **Scribe** | Writes the morning report and the receipt from what the other two recorded. |

Each chunk gets a log line, a hash-chain step and an idempotency key, so a chunk that is
finished stays finished.

## Crash and resume, proven rather than claimed

```bash
bash scripts/pull-the-plug.sh
```

That script runs an uninterrupted control pass, then kills a second pass with `SIGKILL` as soon
as the first chunk has been verified, then resumes it from the checkpoint the dead process left
on disk. The two passes must end with the **identical fingerprint**:

```
control fingerprint: 61a1a643471280746e3b427bc6087deb9d9c5eed160c49c3db2d3124ca8f7d4f
crashed fingerprint: 61a1a643471280746e3b427bc6087deb9d9c5eed160c49c3db2d3124ca8f7d4f
PASS: identical fingerprint after a SIGKILL at chunk 15 and a resume
```

The fingerprint is a pure function of the per-chunk verdicts, deduplicated by chunk and ordered,
so a batch that is replayed after a crash cannot change it. That property was wrong until the
kill test caught it.

## Run it

```bash
npm install
node src/main.js control     # uninterrupted pass, records the fingerprint to compare against
node src/main.js run         # a pass a judge may kill and resume
node src/main.js resume      # continue from the last checkpoint
node src/main.js mutation    # judge corruptions the harness has never seen
bash scripts/pull-the-plug.sh
```

Node 22.18 or later. The fixture is generated deterministically from a seed, so a fresh clone
produces byte-identical chunks and digests.

The generated checker needs one credential in the environment, `MODEL_API_KEY`. If you point the run
at your own copy of the generator, `TIRION_BIN` must be the absolute path to the executable; a bare
name or a relative path is rejected on purpose.

The workflow checks the installer against a pinned SHA-256 digest before execution. This pins the
expected bytes; it does not prove publisher authenticity.

## The fixture and its planted corruptions

`node src/main.js control` generates 40 chunks from seed 1 unless `fixture/data` already exists.
Three of them are deliberately damaged, and the damage is documented in
`fixture/corruptions.md`: one drifted value, one chunk that lost the tail of its rows, and one
chunk whose payload is not the row array it should be.

The morning report is never told which three. It has to find them, which is the difference
between a demo and a proof.

The mutation set goes further: `scripts/mutation-check.js` builds a second fixture from a
different seed and breaks twelve chunks in five ways the demo never used, then asks the same
checker to judge them. A checker tuned to the demo scores badly there.

## The receipt

```json
{
  "schema": 1,
  "run_id": "2026-12-22T13-58-32-461Z",
  "started_at": "...",
  "ended_at": "...",
  "chunks_total": 40,
  "chunks_ok": 37,
  "chunks_failed": 3,
  "failed": [{ "chunk": 12, "table": "items", "status": "drifted" }],
  "rto_seconds": 41,
  "fingerprint": "61a1a6...",
  "control_fingerprint": "61a1a6...",
  "fingerprints_match": true,
  "crash": { "killed_at_chunk": 15, "resumed_from_superstep": 6 },
  "mutation": { "total": 12, "caught": 12 },
  "checker_source": "generated",
  "sonarqube": { "gate": "PASSED", "project": "..." },
  "decision": "DO NOT RELEASE",
  "reasons": ["chunk 12 (items) drifted"]
}
```

`decision` is SAFE TO RELEASE only when nothing failed, the fingerprints match, the mutation set
was fully caught, the checker came from the code generator, and the quality gate passed.

## The checker is generated, and has no fallback

The per-chunk checker is written by the coding agent at the start of a run, then validated: it
must call a known-good chunk `ok` and a tampered chunk not-`ok`, with one repair attempt. If it
cannot pass that validation, the run refuses to produce a release decision and the receipt says
`checker_source: "unavailable"` with the decision `DO NOT RELEASE`. There is deliberately no
built-in fallback: a silent fallback would mean the verification runs whether or not the agent
does, and then the agent is decoration rather than the mechanism.

## Limits, honestly

- The fixture is synthetic. It proves the mechanics, not your production database.
- The fingerprint proves that what came back out matches the record taken at backup time. It
  does not prove the record itself is right.
- Restore time is measured on this fixture; it is not a projection for a real dataset.
- One process, one host. Nothing here coordinates two restorers on the same target.

## Licence

MIT. See `LICENSE`.
