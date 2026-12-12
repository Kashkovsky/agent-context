# Run analysis: vscode#350545

| Arm        | Verified                        | Termination | Tokens | Wall s | Turns | Tool calls | First reference file | Errors | Repeats | Whole-file reads | Search after Threadnote |
| ---------- | ------------------------------- | ----------- | -----: | -----: | ----: | ---------: | -------------------- | -----: | ------: | ---------------: | ----------------------: |
| bare       | false (fail-to-pass tests fail) | completed   | 156.2k |     25 |     6 |          5 | never                |      0 |       0 |                0 |                       0 |
| threadnote | false (fail-to-pass tests fail) | completed   | 127.9k |     21 |     5 |          4 | turn 1, 6 s, Bash    |      0 |       0 |                0 |                       0 |

## bare: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| ---- | ----: | -------------------: | --------------------: | --------: | -----: |
| Bash |     5 |                 2.6k |                  7.2k |       4.7 |      0 |

## bare: calls

| Turn | Tool | Input                                                                                                                         | Latency s | Result tokens | Carried | Flags |
| ---: | ---- | ----------------------------------------------------------------------------------------------------------------------------- | --------: | ------------: | ------: | ----- |
|    1 | Bash | `{"command":"grep -rn \"editorHoverWidget\\\|editorHoverForeground\\\|editorHoverBackground\" src --include=*.ts --inclu...`  |       0.1 |            11 |      55 |       |
|    2 | Bash | `{"command":"grep -rn \"editorHoverForeground\\\|EDITOR_HOVER_FOREGROUND\\\|editorHoverWidget.foreground\" src \| head -30"}` |       0.3 |           519 |    2.1k |       |
|    3 | Bash | `{"command":"cd src/vs; sed -n 180,205p platform/theme/common/colors/editorColors.ts; grep -n \"textLinkForeground\\\|t...`   |       0.1 |          1.1k |    3.3k |       |
|    4 | Bash | `{"command":"cd <slot>/repo/src/vs; sed -n 25,40p editor/contrib/hover/browser/hover.css; sed -n 100,110p editor/contr...`    |       0.1 |           804 |    1.6k |       |
|    5 | Bash | `{"command":"cd <slot>/repo/src/vs\npython3 - <<'E'\nimport re\np='platform/theme/common/colors/editorColors.ts'\ns=op...`    |       4.3 |           169 |     169 |       |

## threadnote: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| ---- | ----: | -------------------: | --------------------: | --------: | -----: |
| Bash |     4 |                  829 |                  2.2k |       4.6 |      0 |

## threadnote: calls

| Turn | Tool | Input                                                                                                                        | Latency s | Result tokens | Carried | Flags |
| ---: | ---- | ---------------------------------------------------------------------------------------------------------------------------- | --------: | ------------: | ------: | ----- |
|    1 | Bash | `{"command":"grep -rn \"editorHoverWidget\\\|editorHoverForeground\" src --include=*.ts --include=*.css -l \| head -30; ...` |       0.1 |           163 |     652 |       |
|    2 | Bash | `{"command":"cd src/vs; sed -n 185,200p platform/theme/common/colors/editorColors.ts; grep -rn \"editorHoverForeground...`   |       0.1 |           271 |     813 |       |
|    3 | Bash | `{"command":"cd <slot>/repo/src/vs; sed -n 25,42p editor/contrib/hover/browser/hover.css; grep -rn \"editorHoverBorder...`   |       0.1 |           314 |     628 |       |
|    4 | Bash | `{"command":"cd <slot>/repo/src/vs; python3 - <<'E'\np='platform/theme/common/colors/editorColors.ts'\ns=open(p).read(...`   |       4.4 |            81 |      81 |       |
