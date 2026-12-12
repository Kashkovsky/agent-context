# Run analysis: vscode#350666

| Arm | Verified | Termination | Tokens | Wall s | Turns | Tool calls | First reference file | Errors | Repeats | Whole-file reads | Search after Threadnote |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| bare | false (fail-to-pass tests fail) | completed | 154.3k | 23 | 6 | 5 | never | 1 | 0 | 0 | 0 |
| threadnote | false (fail-to-pass tests fail) | completed | 161.1k | 24 | 6 | 5 | never | 1 | 0 | 0 | 0 |

## bare: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bash | 5 | 2.3k | 5.9k | 4.9 | 1 |

## bare: calls

| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 1 | Bash | `{"command":"grep -rn \"statusBarItem.remoteBackground\\\|STATUS_BAR_REMOTE_ITEM\\\|REMOTE_HOST_BACKGROUND\" src extensi...` | 0.1 | 19 | 95 |  |
| 2 | Bash | `{"command":"grep -rn \"remoteBackground\\\|statusBarItem\\.\\\|statusBar\\.\" extensions/theme-defaults/themes/2026-*.j...` | 0.0 | 790 | 3.2k |  |
| 3 | Bash | `{"command":"grep -rn \"statusBarItem.remote\\\|remoteHostBackground\" src extensions/theme-defaults \| head"}` | 0.2 | 443 | 1.3k |  |
| 4 | Bash | `{"command":"cd extensions/theme-defaults/themes; grep -n \"activityBarBadge\\\|\\\"badge\\.\\\|remote\" 2026-*.json; se...` | 0.0 | 344 | 688 |  |
| 5 | Bash | `{"command":"cd <slot>/repo/extensions/theme-defaults/themes\npython3 - <<'E'\nimport re\nfor f,bg,hv in [('2026-dark....` | 4.6 | 676 | 676 | error |

## threadnote: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bash | 5 | 2.2k | 6.3k | 4.9 | 1 |

## threadnote: calls

| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 1 | Bash | `{"command":"grep -rn \"statusBarItem.remoteBackground\\\|STATUS_BAR_REMOTE_ITEM_BACKGROUND\\\|remoteHoverBackground\" s...` | 0.1 | 19 | 95 |  |
| 2 | Bash | `{"command":"cd extensions/theme-defaults/themes; grep -n \"statusBarItem\\\|statusBar\\.\\\|button.background\\\|focusBo...` | 0.0 | 656 | 2.6k |  |
| 3 | Bash | `{"command":"cd <slot>/repo; grep -rn \"statusBarItem.remote\" src extensions/theme-defaults \| head -20"}` | 0.3 | 805 | 2.4k |  |
| 4 | Bash | `{"command":"sed -n 590,610p src/vs/workbench/common/theme.ts"}` | 0.0 | 472 | 944 |  |
| 5 | Bash | `{"command":"cd extensions/theme-defaults/themes\nsed -i '' 's\|^\\(\\t\\t\"statusBarItem.prominentHoverBackground\": \...` | 4.4 | 224 | 224 | error |
