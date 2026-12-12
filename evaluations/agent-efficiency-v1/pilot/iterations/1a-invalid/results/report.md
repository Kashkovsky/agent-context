# Agent Efficiency v1: report

Seed `20992fa9e7547aaab21132da2fa57d9821ad0a88290d3fbf006190ac72fe512c`, 10000 bootstrap resamples clustered by task. Ratios are Threadnote / bare.

- H1 (cross-file tokens per completion, upper bound < 1): false
- H2 (cross-file wall time per completion, upper bound < 1): false
- H3 (completion rate difference, lower bound > -0.10): true

| Subset            | Tasks | Tokens ratio   | Wall ratio     | Cost ratio | Rate difference      | Rate bare | Rate Threadnote |
| ----------------- | ----: | -------------- | -------------- | ---------- | -------------------- | --------: | --------------: |
| cross-file        |     1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a        | 0.000 [0.000, 0.000] |     0.000 |           0.000 |
| all               |     1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a        | 0.000 [0.000, 0.000] |     0.000 |           0.000 |
| repository:vscode |     1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a        | 0.000 [0.000, 0.000] |     0.000 |           0.000 |

## Runs

| Run                                           | Counted | Termination | Verified                        | Tokens | Wall s | Turns | Tool calls |
| --------------------------------------------- | ------- | ----------- | ------------------------------- | -----: | -----: | ----: | ---------: |
| runs/vscode-350545/bare/rep-1/attempt-1       | true    | completed   | false (fail-to-pass tests fail) | 156187 |   24.6 |     6 |          5 |
| runs/vscode-350545/threadnote/rep-1/attempt-1 | true    | completed   | false (fail-to-pass tests fail) | 127895 |   20.5 |     5 |          4 |
