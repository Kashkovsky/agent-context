Resolve the issue below in the repository in the current directory. Change the code so that the issue is fixed, and check your change as you would before you open a pull request. Do not commit.

To run unit tests, first build with `pnpm run transpile-client`, then run one test file with `node_modules/.bin/mocha test/unit/node/index.ts --delay --ui=tdd --exit --run <path of a .test.ts file under src/>`. Only tests under `test/common/` and `test/node/` folders run this way.

# The background color of the “Remote Indicator” on the status bar is wrong in new Experiment 2026 theme.

Does this issue occur when all extensions are disabled?: Yes

- VS Code Version: 1.110 (Insiders)
- OS Version: Windows 11 Build 28020 (Canary Channel)

**Steps to Reproduce**:

1. Open a remote session in VS Code.
2. See the remote indicator on the status bar.

The background color of the “Remote Indicator” on the status bar has an issue when it activated: it doesn't match the blue/cyan used by other elements in VS Code Dark (Experiment 2026).

Below is a video under the Dark theme, but I believe the same issue likely exists under the Light theme as well.

**Video**:
