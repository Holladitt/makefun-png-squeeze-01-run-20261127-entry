# Squeeze screenshots into the smallest PNG

Entry for the make.fun bounty [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127) — a lossless PNG encoder that rewrites 8 screenshots into as few bytes as possible, pixel-identical.

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Holladitt/makefun-png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Holladitt/makefun-png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

## Entry

`main.ts` (Node 22, stdlib only) reads 8 screenshots from `/input/<id>/image.png` (1280x720 RGBA) and writes `/output/<id>/image.png` for each — a lossless PNG whose pixels decode exactly the same, in as few bytes as possible. Per instance it analyses the image (unique colours, grey, alpha), picks the smallest colour type (palette / grey / RGB / grey+alpha / RGBA), chooses per-row filters, and encodes the IDAT with an optimal-parsing deflate. Fully deterministic: two runs on the same set produce byte-identical output.

## Run

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
