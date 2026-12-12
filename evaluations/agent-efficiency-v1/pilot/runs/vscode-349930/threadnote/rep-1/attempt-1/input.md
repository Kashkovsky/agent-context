Resolve the issue below in the repository in the current directory. Change the code so that the issue is fixed, and check your change as you would before you open a pull request. Do not commit.

To run unit tests, first build with `pnpm run transpile-client`, then run one test file with `node_modules/.bin/mocha test/unit/node/index.ts --delay --ui=tdd --exit --run <path of a .test.ts file under src/>`. Only tests under `test/common/` and `test/node/` folders run this way.
Before you finish, run the unit tests that cover your change this way and make them pass.

# Sandbox blocks canvas extension from writing its private state

Canvas extensions cannot save their private state when sandboxing is enabled. Observed with Chat progress: writing under `/extension-data/copilot-chat-progress/` fails with `EPERM`.

**Steps to reproduce**
1. Load a canvas extension that saves private state.
2. Enable sandboxing and trigger a state update.

**Expected:** The extension can write its own private state without access to other extensions' data.

**Actual:** Saving fails with a permission error.

Environment, error, and related fix

- VS Code: 1.147.0-insider (`95906867e0763b595ee0c8814ba93fea96798d3e`)
- OS: macOS 26.7.3, arm64
- Feature: Agent Host SDK canvas extensions

Home directory and generated filename redacted:

```text
[Chat progress canvas] EPERM: operation not permitted, open
'/extension-data/copilot-chat-progress/.json..tmp'
```

On this older build, application read access was granted manually so the extension could start. #348433 fixes that application-read problem (#346105), but does not add write access to extension-owned private storage. This failure has not yet been retested on a build containing that fix.

*🤖 Written by GitHub Copilot on behalf of @jruales.*
