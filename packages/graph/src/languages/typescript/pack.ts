import {Effect, Option} from 'effect';
import typescriptPackage from 'typescript/package.json' with {type: 'json'};
import bundledPackage from 'typescript-compiler/package.json' with {type: 'json'};
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {extractFileFacts, extractNativeFileFacts} from '../../extractor.js';
import {
  codeGraphTypeScriptBackend,
  NativeTypeScriptSessionService,
  type CodeGraphTypeScriptBackend,
} from '../../typescript_runtime.js';
import {nativeTypeScriptAssetPins} from '../../typescript_native_asset_pins.js';
import {CodeGraphLanguagePackError, type CodeGraphLanguagePack} from '../types.js';

const EXTRACTOR_POLICY_VERSION =
  'typescript-native-7.1-v6-full-utf16-finite-navigation-proofs-sync-writes-namespace-names-this-members-decorator-free-signatures-empty-navigation-facts-fs-family';
const BUNDLED_POLICY_VERSION =
  'typescript-bundled-v5-full-utf16-finite-navigation-proofs-sync-writes-namespace-names-this-members-decorator-free-signatures-empty-navigation-facts-fs-family';

const nativeExtractor: CodeGraphLanguagePack['extractor'] = {
  extract: file =>
    Effect.gen(function* () {
      const selected = yield* Effect.serviceOption(NativeTypeScriptSessionService);
      if (Option.isNone(selected))
        return yield* CodeGraphLanguagePackError.make({message: 'Native TypeScript parser session is unavailable.'});
      return yield* fromPromiseInterruptible(
        () => extractNativeFileFacts(file, selected.value),
        cause =>
          CodeGraphLanguagePackError.make({message: `Could not extract TypeScript facts from ${file.path}.`, cause}),
      );
    }),
  // A reviewed asset change invalidates all facts from the earlier asset.
  version: sha256HexSync(
    `${EXTRACTOR_POLICY_VERSION}\ntypescript:${typescriptPackage.version}\nasset:${JSON.stringify(nativeTypeScriptAssetPins)}`,
  ),
};

const bundledExtractor: CodeGraphLanguagePack['extractor'] = {
  extract: file =>
    Effect.try({
      try: () => extractFileFacts(file),
      catch: cause =>
        CodeGraphLanguagePackError.make({message: `Could not extract TypeScript facts from ${file.path}.`, cause}),
    }),
  version: sha256HexSync(`${BUNDLED_POLICY_VERSION}\ntypescript:${bundledPackage.version}`),
};

export const typeScriptLanguagePack = (backend: CodeGraphTypeScriptBackend): CodeGraphLanguagePack => ({
  assets: [],
  capabilities: new Set(['calls', 'declarations', 'imports', 'inheritance']),
  extractor: backend === 'native' ? nativeExtractor : bundledExtractor,
  files: [
    {kind: 'extension', language: 'typescript', role: 'source', value: '.ts'},
    {kind: 'extension', language: 'typescript', role: 'source', value: '.tsx'},
    {kind: 'extension', language: 'typescript', role: 'source', value: '.mts'},
    {kind: 'extension', language: 'typescript', role: 'source', value: '.cts'},
    {kind: 'extension', language: 'javascript', role: 'source', value: '.js'},
    {kind: 'extension', language: 'javascript', role: 'source', value: '.jsx'},
    {kind: 'extension', language: 'javascript', role: 'source', value: '.mjs'},
    {kind: 'extension', language: 'javascript', role: 'source', value: '.cjs'},
  ],
  id: 'typescript',
  resolutionStrategy: {domain: 'typescript', version: 'typescript-modules-v2-published-surface'},
  version: '1.0.0',
  workspaceDetector: Option.none(),
});
export const codeGraphLanguagePack = typeScriptLanguagePack(codeGraphTypeScriptBackend);
export const usesNativeTypeScriptExtractor = (pack: CodeGraphLanguagePack): boolean =>
  pack.id === 'typescript' && pack.extractor.version === nativeExtractor.version;
