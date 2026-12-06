import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {Effect, Layer} from 'effect';
import {expect, it} from 'vitest';
import {it as effectIt} from '@effect/vitest';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {BUILTIN_LANGUAGE_PACK_REGISTRY, packCacheIdentity} from '@threadnote/graph/languages/registry';
import {codeGraphLanguagePack as goPack} from '@threadnote/graph/languages/go/pack';
import {codeGraphLanguagePack as javaPack} from '@threadnote/graph/languages/java/pack';
import {codeGraphLanguagePack as rustPack} from '@threadnote/graph/languages/rust/pack';
import {parseNavigationFacts} from '@threadnote/graph/navigation_facts';
import {
  GO_NAVIGATION_PROOF_CACHE_IDENTITY,
  JAVA_NAVIGATION_PROOF_CACHE_IDENTITY,
  RUST_NAVIGATION_PROOF_CACHE_IDENTITY,
} from '@threadnote/graph/query/navigation_facts';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import type {CodeGraphInventoryFile} from '@threadnote/graph/types';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

const GO = `package notes

import (
\t"os"
)

func SaveNote(path string, text string, persist bool) (string, error) {
\tnormalized := normalize(text)
\tif persist {
\t\tif err := os.WriteFile(path, []byte(normalized), 0o600); err != nil {
\t\t\treturn "", err
\t\t}
\t}
\treturn normalized, nil
}
`;
const RUST = `use std::fs;

pub fn save_note(path: &str, text: &str, persist: bool) -> std::io::Result<String> {
    let normalized = normalize(text);
    if persist {
        fs::write(path, &normalized)?;
    }
    Ok(normalized)
}
`;
const JAVA = `package notes;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class Store {
  public static String saveNote(String path, String text, boolean persist) throws IOException {
    String normalized = normalize(text);
    if (persist) {
      Files.writeString(Path.of(path), normalized);
    }
    return normalized;
  }
}
`;
const TYPESCRIPT = `import {writeFileSync} from 'node:fs';

export function saveNote(path: string, text: string, persist: boolean): string {
  const normalized = normalizeNote(text);
  if (persist) {
    writeFileSync(path, normalized);
  }
  return normalized;
}
`;
const PYTHON = `def save_note(path, text, persist):
    normalized = normalize_note(text)
    if persist:
        with open(path, "w") as handle:
            handle.write(normalized)
    return normalized
`;

function file(language: string, path: string, content: string): CodeGraphInventoryFile {
  return {
    blobId: EffectString.repeat(40)('b'),
    content,
    contentHash: sha256HexSync(content),
    path,
    mode: '100644',
    language,
    size: Buffer.byteLength(content),
    source: 'worktree',
  };
}
const slice = (content: string, span: {line: number; column: number; endLine: number; endColumn: number}) => {
  const lines = EffectString.split('\n')(content);
  return span.line === span.endLine
    ? EffectString.slice(span.column - 1, span.endColumn - 1)(lines[span.line - 1])
    : undefined;
};
const edit = (content: string, from: string, to: string) => {
  if (!EffectString.includes(from)(content)) throw new Error(`Missing fixture text: ${from}`);
  return EffectString.replace(from, to)(content);
};

it('pins the Go, Rust and Java pack identities that carry navigation write proofs', () => {
  expect(packCacheIdentity(goPack)).toBe(GO_NAVIGATION_PROOF_CACHE_IDENTITY);
  expect(packCacheIdentity(rustPack)).toBe(RUST_NAVIGATION_PROOF_CACHE_IDENTITY);
  expect(packCacheIdentity(javaPack)).toBe(JAVA_NAVIGATION_PROOF_CACHE_IDENTITY);
});

effectIt.layer(TreeSitterRuntime.layer.pipe(Layer.provideMerge(citationPlatformLayer)))(it => {
  const extract = (language: string, path: string, content: string) =>
    BUILTIN_LANGUAGE_PACK_REGISTRY.extractRawFile(file(language, path, content));
  const cases = [
    ['go', 'store.go', GO, 'os', 'os.WriteFile'],
    ['rust', 'src/store.rs', RUST, 'std::fs', 'fs::write'],
    ['java', 'src/main/java/notes/Store.java', JAVA, 'java.nio.file.Files', 'Files.writeString'],
    ['typescript', 'store.ts', TYPESCRIPT, 'node:fs', 'writeFileSync'],
    ['python', 'store.py', PYTHON, 'builtins', 'open'],
  ] as const;

  it.effect('proves one guarded write per language and survives fact validation', () =>
    Effect.gen(function* () {
      for (const [language, path, content, module, local] of cases) {
        const facts = yield* extract(language, path, content);
        const proofs = facts.navigationFacts?.proofs ?? [];
        expect({language, proofs: proofs.length}).toEqual({language, proofs: 1});
        expect(proofs[0]).toMatchObject({module, local, guard: {branch: 'then'}});
        expect(slice(content, proofs[0].guard.span)).toBe('persist');
        expect(parseNavigationFacts(facts.navigationFacts, facts.symbols, facts.edges)).toEqual(facts.navigationFacts);
      }
    }),
  );

  it.effect('refuses writes outside the finite grammar or with a shadowed or aliased qualifier', () =>
    Effect.gen(function* () {
      const refused: Record<string, readonly [string, string, string]> = {
        'go aliased import': ['go', 'store.go', edit(GO, '\t"os"\n', '\tfiles "os"\n')],
        'go shadowed qualifier': [
          'go',
          'store.go',
          edit(GO, '\tnormalized :=', '\tos := 1\n\t_ = os\n\tnormalized :='),
        ],
        'go guard reassigned': ['go', 'store.go', edit(GO, '\tif persist {', '\tpersist = true\n\tif persist {')],
        'go non-parameter guard': [
          'go',
          'store.go',
          edit(edit(GO, 'persist bool)', 'flag bool)'), '\tnormalized :=', '\tpersist := flag\n\tnormalized :='),
        ],
        'go unguarded write': ['go', 'store.go', edit(edit(GO, '\tif persist {\n', ''), '\t\t}\n\t}\n', '\t\t}\n')],
        'rust missing use': ['rust', 'src/store.rs', edit(RUST, 'use std::fs;\n', '')],
        'rust second write': [
          'rust',
          'src/store.rs',
          edit(
            RUST,
            '        fs::write(path, &normalized)?;\n',
            '        fs::write(path, &normalized)?;\n        fs::write(path, &normalized)?;\n',
          ),
        ],
        'rust computed target': ['rust', 'src/store.rs', edit(RUST, 'fs::write(path,', 'fs::write(other(path),')],
        'java static import': [
          'java',
          'src/main/java/notes/Store.java',
          edit(JAVA, 'import java.nio.file.Files;', 'import static java.nio.file.Files.writeString;'),
        ],
        'java shadowed qualifier': [
          'java',
          'src/main/java/notes/Store.java',
          edit(JAVA, '    String normalized =', '    String Files = text;\n    String normalized ='),
        ],
        'java condition expression': [
          'java',
          'src/main/java/notes/Store.java',
          edit(JAVA, 'if (persist)', 'if (persist && text != null)'),
        ],
        'typescript awaited sync write': [
          'typescript',
          'store.ts',
          edit(TYPESCRIPT, '    writeFileSync(path', '    await writeFileSync(path'),
        ],
        'python open call before guard': [
          'python',
          'store.py',
          edit(PYTHON, '    normalized = normalize_note(text)\n', '    normalized = open(text)\n'),
        ],
      };
      for (const [name, [language, path, content]] of EffectRecord.toEntries(refused)) {
        const facts = yield* extract(language, path, content);
        expect({name, proofs: facts.navigationFacts?.proofs ?? []}).toEqual({name, proofs: []});
      }
      expect(
        (yield* extract('go', 'read.go', 'package notes\n\nfunc Read(path string) string {\n\treturn path\n}\n'))
          .navigationFacts,
      ).toBeUndefined();
    }),
  );
});
