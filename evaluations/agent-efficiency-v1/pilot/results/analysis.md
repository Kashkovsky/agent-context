# Run analysis: vscode#349930

| Arm | Verified | Termination | Tokens | Wall s | Turns | Tool calls | First reference file | Errors | Repeats | Whole-file reads | Search after Threadnote |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| bare | false (empty diff) | completed | 1045.1k | 101 | 25 | 24 | never | 3 | 0 | 0 | 0 |
| threadnote | false (fail-to-pass tests fail) | completed | 1076.5k | 109 | 25 | 25 | turn 4, 18 s, Bash | 6 | 0 | 0 | 3 |

## bare: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bash | 24 | 14.0k | 205.9k | 11.7 | 3 |

## bare: calls

| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 1 | Bash | `{"command":"grep -rIl -i \"extension-data\\\|canvas\" src/vs --include=*.ts \| grep -i -E \"sandbox\|agentHost\" \| head ...` | 0.1 | 11 | 264 |  |
| 2 | Bash | `{"command":"grep -rIl -i \"canvas\" src/vs/platform/agentHost \| head -20; grep -rIn \"extension-data\\\|extensionData\...` | 0.1 | 436 | 10.0k |  |
| 3 | Bash | `{"command":"cd src/vs/platform/agentHost; grep -n \"xtensionHome\\\|extensionReadPaths\\\|ExtensionData\\\|allowWrite\" ...` | 0.0 | 1.6k | 34.8k | refused? |
| 4 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn \"extensionHome\\\|extension-data\\\|extensionData\" nod...` | 0.0 | 584 | 12.3k |  |
| 5 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn \"extensionHome\\\|getLaunchConfig\\\|requestExtensions\...` | 0.1 | 264 | 5.3k |  |
| 6 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; sed -n 125,200p node/copilot/sandboxConfigForSdk.ts; sed -n 270...` | 0.0 | 1.7k | 31.8k |  |
| 7 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; sed -n 405,450p node/copilot/copilotSessionSandbox.ts; grep -n ...` | 0.0 | 988 | 17.8k |  |
| 8 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn \"extensions: {\\\|extensions?: \\\|enabled: .*xtension\...` | 0.0 | 2.2k | 36.7k |  |
| 9 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn -i \"canvas data\\\|private state\\\|extension-data\\\|ca...` | 0.0 | 11 | 176 |  |
| 10 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn -i \"canvas data\\\|private state\\\|extension-data\\\|ca...` | 2.4 | 1.2k | 18.3k |  |
| 11 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn \"getLaunchConfig\\\|_extensionHome\\\|applyLaunchConfig...` | 0.0 | 407 | 5.7k |  |
| 12 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn \"home\" node/copilot/copilotHomeService.ts 2>/dev/nul...` | 0.1 | 342 | 4.4k | refused? |
| 13 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn \"interface ICopilotHomeService\" -B3 -A12 . \| head -40"}` | 0.1 | 8 | 96 |  |
| 14 | Bash | `{"command":"cd <slot>/repo/src/vs; grep -rn \"ICopilotHomeService\\b\" --include=*.ts -l . \| head -3; grep -rn \"copi...` | 0.0 | 379 | 4.2k |  |
| 15 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn \"\\.copilot\\\|deniedPaths\" node/copilot/*.ts common/...` | 0.0 | 659 | 6.6k |  |
| 16 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; grep -rn \"function getSessionSandboxConfig\" -A50 node common ...` | 0.1 | 1.1k | 9.6k |  |
| 17 | Bash | `{"command":"cd <slot>/repo; ls node_modules/@github/copilot-sdk/dist 2>/dev/null \| head; grep -rn \"extension-data\\\|...` | 0.0 | 18 | 144 |  |
| 18 | Bash | `{"command":"cd <slot>/repo; ls node_modules/@github 2>&1 \| head; grep -rl \"extension-data\" node_modules/@github 2>/...` | 0.0 | 13 | 91 |  |
| 19 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; sed -n 5205,5220p node/copilot/copilotAgent.ts; sed -n 1880,189...` | 0.0 | 399 | 2.4k |  |
| 20 | Bash | `{"command":"cd <slot>/repo; git log -1 --format=%cd; grep -n \"extensionHome\\\|extension-data\" -r src/vs/platform/ag...` | 0.0 | 515 | 2.6k |  |
| 21 | Bash | `{"command":"cd <slot>/repo/src/vs; grep -rn \"denyRead\\\|deniedPaths\" --include=*.ts platform/agentHost/common platf...` | 0.0 | 11 | 44 |  |
| 22 | Bash | `{"command":"cd <slot>/repo/src/vs; grep -rn \"denyRead\" platform/agentHost/common platform/sandbox workbench/contrib...` | 0.0 | 465 | 1.4k |  |
| 23 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; sed -n 90,100p node/copilot/copilotSessionSandbox.ts; sed -n 39...` | 0.0 | 417 | 834 |  |
| 24 | Bash | `{"command":"cd <slot>/repo; (pnpm run transpile-client >/dev/null 2>&1; node_modules/.bin/mocha test/unit/node/index....` | 8.3 | 370 | 370 | refused? |

## threadnote: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bash | 24 | 14.2k | 184.9k | 17.0 | 6 |
| mcp__threadnote__context_brief | 1 | 429 | 10.3k | 3.7 | 0 |

## threadnote: calls

| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 1 | mcp__threadnote__context_brief | `{"task":"Sandbox blocks canvas extension from writing private state under extension-data; add write access for own ex...` | 3.7 | 429 | 10.3k | unused |
| 1 | Bash | `{"command":"grep -rIl \"extension-data\\\|canvas\" src/vs/platform/agentHost --include=*.ts \| head -30"}` | 3.2 | 11 | 264 | search-after-tn |
| 2 | Bash | `{"command":"grep -rIlE \"sandbox\" src/vs/platform/agentHost \| head -30; grep -rInE \"extension-data\|extensionData\|ca...` | 0.2 | 853 | 19.6k | search-after-tn |
| 3 | Bash | `{"command":"cd src/vs/platform/agentHost; sed -n 215,330p node/copilot/sandboxConfigForSdk.ts; grep -n \"extensionDat...` | 0.0 | 2.3k | 50.2k | refused?, search-after-tn |
| 4 | Bash | `{"command":"cd <slot>/repo; git log --oneline \| head -3; grep -rn \"extensionHome\\\|extension-data\" src/vs --include...` | 0.0 | 758 | 15.9k |  |
| 5 | Bash | `{"command":"cd <slot>/repo; grep -rnE \"buildSandboxConfigForSdk\|resolveAttachedPathGrants\" src --include='*.ts' \| g...` | 0.3 | 272 | 5.4k |  |
| 6 | Bash | `{"command":"cd <slot>/repo; grep -n \"_extensionHome\\\|extensionHome\" src/vs/platform/agentHost/node/copilot/copilot...` | 0.1 | 129 | 2.5k |  |
| 7 | Bash | `{"command":"cd <slot>/repo; grep -rn \"getLaunchConfig\" src --include='*.ts' \| grep -v \"/test/\"; sed -n 405,445p s...` | 0.3 | 669 | 12.0k |  |
| 8 | Bash | `{"command":"cd <slot>/repo; sed -n 6535,6560p src/vs/platform/agentHost/node/copilot/copilotAgentSession.ts; grep -n ...` | 2.2 | 906 | 15.4k |  |
| 9 | Bash | `{"command":"cd <slot>/repo; grep -rn \"requestExtensions\\\|getLaunchSandboxConfig\\\|applyLaunchSandbox\" src --includ...` | 0.3 | 283 | 4.5k | refused? |
| 10 | Bash | `{"command":"cd <slot>/repo; grep -n \"extensions\" src/vs/platform/agentHost/node/copilot/copilotSessionLauncher.ts \|...` | 0.0 | 703 | 10.5k | refused? |
| 11 | Bash | `{"command":"cd <slot>/repo; grep -n \"readonlyPaths\\\|deniedPaths\" src/vs/platform/agentHost/node/copilot/copilotSes...` | 0.0 | 131 | 1.8k |  |
| 12 | Bash | `{"command":"cd <slot>/repo; grep -n \"_computeConfig\\\|_extensionHome\" src/vs/platform/agentHost/node/copilot/copilo...` | 0.1 | 353 | 4.6k |  |
| 13 | Bash | `{"command":"cd <slot>/repo; sed -n 1070,1105p src/vs/platform/agentHost/test/node/copilotSessionLauncher.test.ts; gre...` | 0.0 | 527 | 6.3k |  |
| 14 | Bash | `{"command":"cd <slot>/repo; grep -rn \"extension-data\\\|extensionData\\\|dataDir\" node_modules/@github/copilot*/ --in...` | 0.1 | 22 | 242 |  |
| 15 | Bash | `{"command":"cd <slot>/repo; sed -n 445,500p src/vs/platform/agentHost/node/copilot/copilotSessionSandbox.ts; sed -n 5...` | 0.0 | 1.5k | 15.3k |  |
| 16 | Bash | `{"command":"cd <slot>/repo; grep -rn \"\\.copilot\" src/vs/platform/agentHost --include='*.ts' -l \| grep -v test \| he...` | 0.1 | 496 | 4.5k |  |
| 17 | Bash | `{"command":"cd <slot>/repo; grep -rn \"extension-data\\\|extensions.*home\\\|extensionsDir\\\|extension_data\" src/vs/pl...` | 0.1 | 45 | 360 |  |
| 18 | Bash | `{"command":"cd <slot>/repo; sed -n 175,200p src/vs/platform/agentHost/node/copilot/sandboxConfigForSdk.ts; git grep -...` | 0.1 | 455 | 3.2k | refused? |
| 19 | Bash | `{"command":"cd <slot>/repo; grep -n -i \"canvas\" src/vs/platform/agentHost/AGENTS.md \| grep -i \"sandbox\\\|writ\\\|da...` | 0.0 | 301 | 1.8k |  |
| 20 | Bash | `{"command":"cd <slot>/repo; grep -rn \"deniedPaths\" src/vs --include='*.ts' \| grep -v \"/test/\" \| cut -c1-220 \| hea...` | 0.3 | 694 | 3.5k | refused? |
| 21 | Bash | `{"command":"cd <slot>/repo; grep -rn \"ICopilotHomeService\" src --include='*.ts' -l \| head; grep -rn \"get home\\\|ho...` | 0.1 | 184 | 736 |  |
| 22 | Bash | `{"command":"cd <slot>/repo; grep -rn \"function applySandboxConfig\" -A40 src/vs/platform/agentHost/node/copilot/ \| h...` | 0.1 | 1.2k | 3.7k |  |
| 23 | Bash | `{"command":"cd <slot>/repo; sed -n 40,100p src/vs/platform/agentHost/node/sessionSandbox.ts"}` | 0.0 | 1.0k | 2.1k |  |
| 24 | Bash | `{"command":"cd <slot>/repo; python3 - <<'E'\np='src/vs/platform/agentHost/node/copilot/sandboxConfigForSdk.ts'\ns=ope...` | 9.5 | 336 | 336 | refused? |
