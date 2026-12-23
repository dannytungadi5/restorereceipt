# Morning report: sample-local-2026-12-23

Decision: **DO NOT RELEASE**. Restore is not usable.
Restore time: <1 s. Fixture-only measurement, not an estimate for a real dataset.

Failed chunks:
- Chunk 12 (items), drifted. Source copy matches manifest digest. Action: restore again from the source copy.
- Chunk 27 (payments), short. Source copy does not match manifest digest. Action: replace the source copy.
- Chunk 33 (payments), corrupt. Source copy does not match manifest digest. Action: replace the source copy.
