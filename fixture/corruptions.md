# Planted corruptions

Fixture seed 6, 40 chunks. Set a04ddf703e709d4e.

These are the demo corruptions. They are documented here, never in the morning report or the receipt,
so the report has to find them rather than read them off a list.

| chunk | table | kind | what changed |
| --- | --- | --- | --- |
| 12 | items | drifted | one value changed after the digest was taken |
| 27 | payments | short | kept 3 of 6 rows |
| 33 | payments | corrupt | payload is an object, not the expected row array |
