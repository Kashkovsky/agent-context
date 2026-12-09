/**
 * Hosted Windows (x64 and ARM) and macOS Intel runners take 2-6 times as long as macOS arm64 or Linux for the
 * same native-process, compile and SQLite work. Scale a test budget that was set for a fast host by one shared
 * factor instead of per-test platform constants.
 */
export const slowPlatformTimeoutMultiplier =
  process.platform === 'win32' || (process.platform === 'darwin' && process.arch === 'x64') ? 3 : 1;

export function slowPlatformTimeout(milliseconds: number): number {
  return milliseconds * slowPlatformTimeoutMultiplier;
}
