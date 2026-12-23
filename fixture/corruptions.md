# Planted corruptions

Fixture seed 1, 40 chunks. Set 931ff0123334aba5.

These are the demo corruptions, listed here so the fixture can be reproduced.
The receipt is derived from the verifier results, not from this document.

| chunk | table | kind | what changed |
| --- | --- | --- | --- |
| 12 | items | drifted | one value changed after the digest was taken |
| 27 | payments | short | kept 10 of 20 rows |
| 33 | payments | corrupt | payload is an object, not the expected row array |
