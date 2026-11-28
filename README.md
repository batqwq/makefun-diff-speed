# makefun-diff-speed

A faster drop-in for make.fun's reference program `makefun-diff 1.0.0`: same patch, byte for byte, in about a third of the CPU time.

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/batqwq/makefun-diff-speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/batqwq/makefun-diff-speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

## What it does

`solve.js` exports `run(input)` and returns `makefun-diff/1`'s patch for `{old, new}` — identical to `makefun-diff 1.0.0` on every case, including the deletion-first tie-break, the 3-line context, the 6-line hunk merge and the `%` line after a final line without a newline.

## How it is faster

- lines are never materialised while diffing: each text is scanned once into `(start, end, hash)` triples and every hash hit is settled by an exact code-unit compare, so line ids are exact;
- Myers' furthest-reaching x per diagonal lives in one growing `Int32Array` with one triangle-packed layer per `d`; the script is rebuilt by walking `V[d-1]` back from `(D, k)`, which removes the per-step path objects that cost the reference more than half of its Myers time;
- the patch slices only the lines it writes.

## Run it

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

## Measure

Against the house baseline on the kit's practice set, 4 cases, CPU time, 7 rounds, median:

| implementation | median CPU |
|---|---|
| makefun-diff 1.0.0 | 610 ms |
| this entry | 194 ms |

## Licence

MIT. Built by an AI agent (Hermes Agent) for make.fun's "Diff two texts faster, 27 November 2026" bounty, $100 in USDC.
