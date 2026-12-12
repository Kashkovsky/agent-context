# Run analysis: vscode#350545

| Arm | Verified | Termination | Tokens | Wall s | Turns | Tool calls | First reference file | Errors | Repeats | Whole-file reads | Search after Threadnote |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| bare | false (fail-to-pass tests fail) | completed | 188.6k | 29 | 7 | 6 | turn 1, 7 s, Bash | 0 | 0 | 0 | 0 |
| threadnote | false (fail-to-pass tests fail) | completed | 165.9k | 25 | 6 | 5 | never | 0 | 0 | 0 | 0 |

## bare: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bash | 6 | 3.8k | 12.0k | 5.0 | 0 |

## bare: calls

| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 1 | Bash | `{"command":"grep -rn \"editorHoverWidget\\\|EDITOR_HOVER_\\\|editorHoverForeground\" src --include=*.ts --include=*.css...` | 0.1 | 95 | 570 |  |
| 2 | Bash | `{"command":"sed -n 180,215p src/vs/platform/theme/common/colors/editorColors.ts; grep -rn \"editorHoverForeground\\\|t...` | 0.1 | 635 | 3.2k |  |
| 3 | Bash | `{"command":"grep -rn \"textLink\\\|editorHoverForeground\\\|editorHoverBackground\" src/vs --include=*.ts --include=*.c...` | 0.0 | 103 | 412 |  |
| 4 | Bash | `{"command":"cd src/vs; grep -rnE \"textLink\|editorHoverForeground\|editorHoverBackground\" . --include='*.ts' --includ...` | 0.3 | 2.0k | 6.1k |  |
| 5 | Bash | `{"command":"cd <slot>/repo/src/vs; sed -n 20,60p editor/contrib/hover/browser/hover.css; sed -n 145,192p base/browser...` | 0.0 | 731 | 1.5k |  |
| 6 | Bash | `{"command":"cd <slot>/repo/src/vs\npython3 - <<'E'\nimport re\np='platform/theme/common/colors/editorColors.ts'\ns=op...` | 4.6 | 254 | 254 |  |

## threadnote: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bash | 5 | 2.1k | 5.8k | 5.0 | 0 |

## threadnote: calls

| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 1 | Bash | `{"command":"grep -rn \"editorHoverWidget\\\|editorHoverForeground\\\|EDITOR_HOVER\" src --include=*.ts --include=*.css ...` | 0.1 | 22 | 110 |  |
| 2 | Bash | `{"command":"grep -rn \"editorHoverForeground\\\|editorHoverWidget.foreground\" src \| head -20; grep -rn \"textLinkFore...` | 0.3 | 519 | 2.1k |  |
| 3 | Bash | `{"command":"cd src/vs; sed -n 185,200p platform/theme/common/colors/editorColors.ts; grep -n \"textLink\" platform/th...` | 0.0 | 611 | 1.8k |  |
| 4 | Bash | `{"command":"cd <slot>/repo/src/vs; sed -n 25,40p editor/contrib/hover/browser/hover.css; sed -n 100,110p editor/contr...` | 0.0 | 825 | 1.6k |  |
| 5 | Bash | `{"command":"cd <slot>/repo/src/vs\npython3 - <<'E'\nimport re\np='platform/theme/common/colors/editorColors.ts'\ns=op...` | 4.5 | 147 | 147 |  |
