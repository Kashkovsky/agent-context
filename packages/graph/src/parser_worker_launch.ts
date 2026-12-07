import {Option, String as EffectString, pipe} from 'effect';
import {platformPathFor, type SystemInfoShape} from '@threadnote/platform/system';
import {CODE_GRAPH_PARSER_WORKER_ARGUMENT} from './worker_protocol.js';
import type {ParserWorkerSpawnOptions} from './parser_worker.js';
import {NATIVE_TYPESCRIPT_PREPARED_ASSET_ENV} from './typescript_native_asset_pins.js';
import {EXPERIMENTAL_TYPESCRIPT_PARSER_ENV, type CodeGraphTypeScriptBackend} from './typescript_runtime.js';

/**
 * A compiled executable only ever uses its packaged `runtime/typescript`; the source-mode prepared-asset variable is
 * ignored there. Source mode reads that variable through SystemInfo and has no other fallback.
 */
function nativeTypeScriptAssetDirectory(
  system: SystemInfoShape,
  script: Option.Option<string>,
): {readonly compilerAssetDirectory?: string} {
  if (Option.isNone(script)) {
    const path = platformPathFor(system.platform);
    return {compilerAssetDirectory: path.join(path.dirname(system.executablePath), 'runtime', 'typescript')};
  }
  const prepared = system.environment()[NATIVE_TYPESCRIPT_PREPARED_ASSET_ENV];
  return prepared ? {compilerAssetDirectory: prepared} : {};
}

/** The native TypeScript asset this process may use: the packaged one beside a compiled executable, else the prepared one. */
export function nativeTypeScriptAssetDirectoryFor(system: SystemInfoShape): string | undefined {
  return nativeTypeScriptAssetDirectory(system, developmentStandaloneScript(system)).compilerAssetDirectory;
}

export function parserWorkerSpawnOptions(
  system: SystemInfoShape,
  threadnoteHome: string,
  typeScriptBackend: CodeGraphTypeScriptBackend,
): ParserWorkerSpawnOptions {
  const script = developmentStandaloneScript(system);
  return {
    arguments: [...Option.toArray(script), CODE_GRAPH_PARSER_WORKER_ARGUMENT],
    cwd: system.currentDirectory(),
    ...(typeScriptBackend === 'native' ? nativeTypeScriptAssetDirectory(system, script) : {}),
    environment: {
      ...system.intendedChildEnvironment(system.environment(), 'parser-worker'),
      [EXPERIMENTAL_TYPESCRIPT_PARSER_ENV]: typeScriptBackend,
      THREADNOTE_NATIVE_TYPESCRIPT_PIPE: undefined,
      THREADNOTE_NATIVE_TYPESCRIPT_DIRECTORY: undefined,
      THREADNOTE_NATIVE_TYPESCRIPT_SDK: undefined,
      THREADNOTE_HOME: threadnoteHome,
      THREADNOTE_CODE_GRAPH_PARSER_WORKER: '1',
    },
    executable: system.executablePath,
  };
}

function developmentStandaloneScript(system: SystemInfoShape): Option.Option<string> {
  const executableName = pipe(system.executablePath, EffectString.replaceAll('\\', '/'), EffectString.split('/')).at(
    -1,
  );
  if (executableName !== 'bun' && executableName !== 'bun.exe') return Option.none();
  const candidate = system.processArguments[1];
  if (candidate && /(?:^|[/\\])(?:standalone\.(?:js|ts)|threadnote\.cjs)$/i.test(candidate)) {
    return Option.some(candidate);
  }
  // Test and library callers do not run through standalone.ts themselves, but
  // Bun can execute the source entrypoint directly for an isolated worker.
  return Option.some(system.developmentEntrypoint);
}
