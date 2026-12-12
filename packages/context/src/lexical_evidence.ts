import {Array as EffectArray, Effect, FileSystem, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {repositoryIdentityWords, taskSearchQuery} from '@threadnote/graph/query/task_discovery';
import {codeGraphSymbolPathClass} from '@threadnote/graph/store/query/core';
import {
  CommandExecutor,
  CommandFailed,
  CommandOutputLimitExceeded,
  CommandTimedOut,
} from '@threadnote/platform/command';
import {isReadCleanupUnconfirmed, readDeadlineRemaining, type ReadDeadline} from '@threadnote/platform/read_deadline';
import {SystemInfo} from '@threadnote/platform/system';
import type {ContextBriefLexicalEvidenceV1, ContextBriefLexicalHitV1} from './types.js';

/**
 * Live text search for change sites that the code graph does not index: configuration keys in string literals and
 * registrations in XML, JSON or properties files. The scan runs only `git grep` over tracked files and never runs
 * repository code. Hits are untrusted text matches, never graph or semantic evidence.
 */
export const CONTEXT_BRIEF_LEXICAL_MAXIMUM_PATTERNS = 12;
export const CONTEXT_BRIEF_LEXICAL_MAXIMUM_HITS = 5;
export const CONTEXT_BRIEF_LEXICAL_MAXIMUM_TERMS = 4;
/** The scan of all tracked files stops at this time, so the scan never makes a brief much slower. */
export const CONTEXT_BRIEF_LEXICAL_CODE_SCAN_MILLISECONDS = 2_500;
export const CONTEXT_BRIEF_LEXICAL_CONFIG_SCAN_MILLISECONDS = 2_500;
/**
 * A Git index larger than this (about 100,000 tracked files) skips the scan of all tracked files. Such a scan takes
 * many seconds and takes CPU from memory recall; the scan of registration and configuration files still runs.
 */
export const CONTEXT_BRIEF_LEXICAL_CODE_SCAN_INDEX_BYTES = 16_777_216;
export const CONTEXT_BRIEF_LEXICAL_OUTPUT_BYTES = 2_097_152;
export const CONTEXT_BRIEF_LEXICAL_MAXIMUM_LINES_PER_FILE = 50;

export const CONTEXT_BRIEF_LEXICAL_SCAN_DEADLINE_GAP = 'lexical-scan-deadline';
export const CONTEXT_BRIEF_LEXICAL_SCAN_UNAVAILABLE_GAP = 'lexical-scan-unavailable';
/** Git refused the checkout because another user owns it; `git config --global --add safe.directory` allows it. */
export const CONTEXT_BRIEF_LEXICAL_SCAN_UNSAFE_REPOSITORY_GAP = 'lexical-scan-unsafe-repository';
export const CONTEXT_BRIEF_LEXICAL_CODE_SCAN_DEADLINE_GAP = 'lexical-code-scan-deadline';
export const CONTEXT_BRIEF_LEXICAL_CODE_SCAN_OUTPUT_GAP = 'lexical-code-scan-output-limit';
export const CONTEXT_BRIEF_LEXICAL_CODE_SCAN_SKIPPED_GAP = 'lexical-code-scan-skipped-large-repository';
export const CONTEXT_BRIEF_LEXICAL_CODE_SCAN_UNAVAILABLE_GAP = 'lexical-code-scan-unavailable';
export const CONTEXT_BRIEF_LEXICAL_CONFIG_SCAN_GAP = 'lexical-config-scan-unavailable';

/** Registration and configuration files. A scan of only these files is fast also in very large repositories. */
export const CONTEXT_BRIEF_LEXICAL_CONFIG_PATHSPECS: readonly string[] = [
  '*.xml',
  '*.json',
  '*.jsonc',
  '*.properties',
  '*.yaml',
  '*.yml',
  '*.toml',
  '*.gradle',
  '*.gradle.kts',
  ':(exclude)*lock.json',
];

const PATH_CLASS_ORDER = {documentation: 2, implementation: 0, test: 1} as const;

const CONFIG_FILE = /\.(?:xml|json|jsonc|properties|ya?ml|toml|gradle|gradle\.kts)$/iu;

/**
 * Words that occur in a large part of any repository. A pattern made only of them is weak, so it ranks last.
 */
const GENERIC_WORDS: ReadonlySet<string> = new Set([
  'current',
  'data',
  'default',
  'file',
  'get',
  'item',
  'line',
  'list',
  'name',
  'path',
  'project',
  'root',
  'set',
  'text',
  'type',
  'user',
  'value',
]);

interface PatternCandidate {
  readonly pattern: string;
  readonly score: number;
}

/**
 * Fixed-string, case-insensitive patterns for the task. Explicit identifiers (dotted, snake, camel case or in
 * backticks) come first. Other patterns join nearby content words, so `editor popup menu` matches
 * `EditorPopupMenu` and `editor.popup`. A single common word alone is never a pattern.
 */
export function contextBriefLexicalPatterns(
  task: string,
  identityWords: ReadonlySet<string> = new Set(),
): readonly string[] {
  const {explicit, words} = contextBriefLexicalTaskWords(task, identityWords);
  const weight = (word: string) => (GENERIC_WORDS.has(word) ? 0.5 : 1);
  const candidates: PatternCandidate[] = [];
  const add = (pattern: string, score: number) => {
    if (pattern.length >= 6) candidates.push({pattern, score});
  };
  for (let index = 0; index < words.length; index += 1) {
    const first = words[index];
    const second = words[index + 1];
    const third = words[index + 2];
    if (second !== undefined) {
      const pair = weight(first) + weight(second);
      add(first + second, pair);
      add(`${first}.${second}`, pair * 0.95);
      add(`${second}.${first}`, pair * 0.95);
      if (third !== undefined) add(first + second + third, pair + weight(third));
    }
    if (third !== undefined) {
      const skip = weight(first) + weight(third);
      add(first + third, skip * 0.9);
      add(`${first}.${third}`, skip * 0.85);
      add(`${third}.${first}`, skip * 0.85);
    }
  }
  if (candidates.length === 0 && explicit.length === 0) {
    for (const word of words) if (word.length >= 8 && !GENERIC_WORDS.has(word)) add(word, 0.5);
  }
  const ranked = candidates.sort(
    (left, right) =>
      right.score - left.score ||
      right.pattern.length - left.pattern.length ||
      (left.pattern < right.pattern ? -1 : left.pattern > right.pattern ? 1 : 0),
  );
  const patterns = [...explicit];
  for (const candidate of ranked) {
    if (patterns.length >= CONTEXT_BRIEF_LEXICAL_MAXIMUM_PATTERNS) break;
    if (!patterns.includes(candidate.pattern)) patterns.push(candidate.pattern);
  }
  return patterns.slice(0, CONTEXT_BRIEF_LEXICAL_MAXIMUM_PATTERNS);
}

/**
 * The task's explicit identifiers (dotted, snake or camel case; lower case) and its content words (lower case,
 * singular, three letters or more), in task order. Request, question and function words are not content words.
 */
export function contextBriefLexicalTaskWords(
  task: string,
  identityWords: ReadonlySet<string> = new Set(),
): {
  readonly explicit: readonly string[];
  readonly words: readonly string[];
} {
  const explicit: string[] = [];
  const words: string[] = [];
  for (const raw of EffectString.split(/\s+/u)(taskSearchQuery(EffectString.slice(0, 4_096)(task), identityWords))) {
    const token = EffectString.replace(/^[`'"([{<]+|[`'")\]}>.,;:!?]+$/gu, '')(raw);
    // A quoted or backticked word names a literal or identifier as written, so it is a pattern of its own.
    const quoted = /^[`'"]/u.test(raw) && /[`'"][.,;:!?)]*$/u.test(raw);
    if (/^\p{L}+(?:'s|’s)?$/u.test(token) && !/\p{Ll}\p{Lu}/u.test(token) && !(quoted && token.length >= 4)) {
      const word = singular(EffectString.toLowerCase(EffectString.replace(/(?:'s|’s)$/u, '')(token)));
      if (word.length >= 3 && !words.includes(word)) words.push(word);
      continue;
    }
    if (
      token.length >= 4 &&
      token.length <= 96 &&
      !EffectString.includes('/')(token) &&
      /^[\p{L}\p{N}_$.-]+$/u.test(token) &&
      /\p{L}/u.test(token) &&
      (quoted || /[._]/u.test(token) || /\p{L}-\p{L}/u.test(token) || /\p{Ll}\p{Lu}/u.test(token))
    ) {
      const identifier = EffectString.toLowerCase(token);
      if (!explicit.includes(identifier)) explicit.push(identifier);
    }
  }
  return {explicit, words};
}

function singular(word: string): string {
  if (word.length > 4 && /ies$/u.test(word)) return EffectString.replace(/ies$/u, 'y')(word);
  if (/sses$/u.test(word)) return EffectString.replace(/es$/u, '')(word);
  if (word.length > 3 && /s$/u.test(word) && !/(?:ss|us|is)$/u.test(word)) return EffectString.replace(/s$/u, '')(word);
  return word;
}

export interface ContextBriefLexicalMatch {
  readonly line: number;
  readonly path: string;
  /** The matched text as written in the file. */
  readonly text: string;
}

/**
 * Parse `git grep -z -n -o` output: `path NUL line NUL match LF` per match. With `-z` a path is not quoted and may
 * contain a line feed, so records are read by their NUL fields, not split on line feeds.
 */
export function parseContextBriefLexicalGrepOutput(stdout: string): readonly ContextBriefLexicalMatch[] {
  const matches: ContextBriefLexicalMatch[] = [];
  const record = /([^\0]+)\0(\d+)\0([^\0\n]+)\n/gu;
  for (let found = record.exec(stdout); found !== null; found = record.exec(stdout)) {
    const [, path, lineText, text] = found;
    const line = Number(lineText);
    if (path === undefined || text === undefined || !Number.isSafeInteger(line) || line < 1) continue;
    matches.push({line, path, text});
  }
  return matches;
}

/**
 * Rank files by the task words their matched texts cover. A word weighs more when few matched files cover it, so a
 * file that joins a rare task word with the common ones (`editor.limit` beside many `EditorGroup` files) ranks above
 * a file with many matches of common words only. Ties prefer the file whose one matched text joins the most task
 * words (`trimTrailingWhitespace` over separate `trailingWhitespace` and `trimWhitespace`), then more and rarer
 * matched texts, then registration and configuration files, then the path. Each hit names the line that covers
 * the most task words. `words` are the explicit identifiers and content words of the task, in lower case.
 */
export function rankContextBriefLexicalHits(
  matches: readonly ContextBriefLexicalMatch[],
  words: readonly string[],
  maximumHits: number = CONTEXT_BRIEF_LEXICAL_MAXIMUM_HITS,
): readonly ContextBriefLexicalHitV1[] {
  const covered = new Map<string, readonly string[]>();
  const wordsOf = (key: string) => {
    let found = covered.get(key);
    if (found === undefined) {
      found = EffectArray.filter(words, word => EffectString.includes(word)(key));
      covered.set(key, found);
    }
    return found;
  };
  const files = new Map<string, {terms: Map<string, string>; lines: Map<number, Set<string>>; words: Set<string>}>();
  for (const match of matches) {
    const key = EffectString.toLowerCase(match.text);
    const file = files.get(match.path) ?? {lines: new Map(), terms: new Map(), words: new Set<string>()};
    if (!file.terms.has(key)) file.terms.set(key, match.text);
    for (const word of wordsOf(key)) file.words.add(word);
    const line = file.lines.get(match.line) ?? new Set<string>();
    line.add(key);
    file.lines.set(match.line, line);
    files.set(match.path, file);
  }
  const fileCounts = new Map<string, number>();
  const wordCounts = new Map<string, number>();
  for (const file of files.values()) {
    for (const key of file.terms.keys()) fileCounts.set(key, (fileCounts.get(key) ?? 0) + 1);
    for (const word of file.words) wordCounts.set(word, (wordCounts.get(word) ?? 0) + 1);
  }
  const rarity = (key: string) => Math.log2(1 + files.size / (fileCounts.get(key) ?? 1));
  const wordWeight = (word: string) => Math.log2(1 + files.size / (wordCounts.get(word) ?? 1));
  // Sum in task word order, so two files that cover the same words get the same score.
  const coverage = (keys: Iterable<string>) => {
    const found = new Set(EffectArray.flatMap([...keys], wordsOf));
    return EffectArray.reduce(
      EffectArray.filter(words, word => found.has(word)),
      0,
      (sum, word) => sum + wordWeight(word),
    );
  };
  const ranked = EffectArray.map([...files.entries()], ([path, file]) => {
    let bestLine = 0;
    let bestCoverage = -1;
    let bestRarity = 0;
    for (const [line, keys] of file.lines) {
      const lineCoverage = coverage(keys);
      const lineRarity = EffectArray.reduce([...keys], 0, (sum, key) => sum + rarity(key));
      if (
        lineCoverage > bestCoverage ||
        (lineCoverage === bestCoverage && (lineRarity > bestRarity || (lineRarity === bestRarity && line < bestLine)))
      ) {
        bestLine = line;
        bestCoverage = lineCoverage;
        bestRarity = lineRarity;
      }
    }
    const terms = [...file.terms.entries()].sort(([left], [right]) => rarity(right) - rarity(left));
    const lowerPath = EffectString.toLowerCase(path);
    return {
      config: CONFIG_FILE.test(path),
      coverage: coverage(file.terms.keys()),
      pathClass: PATH_CLASS_ORDER[codeGraphSymbolPathClass(path)],
      pathWords: EffectArray.filter(words, word => EffectString.includes(word)(lowerPath)).length,
      joined: Math.max(...EffectArray.map([...file.terms.keys()], key => wordsOf(key).length)),
      line: bestLine,
      path,
      score: EffectArray.reduce(terms, 0, (sum, [key]) => sum + rarity(key)),
      terms: EffectArray.map(terms, ([, text]) => text),
    };
  }).sort(
    (left, right) =>
      right.coverage - left.coverage ||
      right.joined - left.joined ||
      right.terms.length - left.terms.length ||
      right.score - left.score ||
      // On a tie, code beats its tests and documentation, and a path that names task words beats one that does not.
      left.pathClass - right.pathClass ||
      right.pathWords - left.pathWords ||
      Number(right.config) - Number(left.config) ||
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
  );
  return EffectArray.map(ranked.slice(0, maximumHits), (hit, rank) => ({
    id: `lexical:${hit.path}:${hit.line}`,
    line: hit.line,
    path: hit.path,
    rank,
    terms: hit.terms.slice(0, CONTEXT_BRIEF_LEXICAL_MAXIMUM_TERMS),
  }));
}

/**
 * Why `git rev-parse` failed. Only a directory outside every Git checkout means "no scan, no gap". Git refuses a
 * checkout that another user owns (`safe.directory`); every other failure is an unavailable scan, never silence.
 */
export function contextBriefLexicalRevParseFailure(stderr: string): string {
  const message = EffectString.toLowerCase(stderr);
  if (EffectString.includes('not a git repository')(message)) return 'not-a-checkout';
  if (EffectString.includes('dubious ownership')(message) || EffectString.includes('safe.directory')(message))
    return CONTEXT_BRIEF_LEXICAL_SCAN_UNSAFE_REPOSITORY_GAP;
  return CONTEXT_BRIEF_LEXICAL_SCAN_UNAVAILABLE_GAP;
}

type ScanOutcome =
  | {readonly kind: 'matches'; readonly matches: readonly ContextBriefLexicalMatch[]}
  | {readonly kind: 'deadline' | 'output-limit' | 'skipped' | 'unavailable'};

const isCommandFailed = Schema.is(CommandFailed);
const isTimedOut = Schema.is(CommandTimedOut);
const isOutputLimit = Schema.is(CommandOutputLimitExceeded);

/**
 * Two concurrent scans inside the brief's shared read deadline: registration and configuration files always, and
 * all tracked files only in a repository that is not very large and only when that scan ends in its shorter time.
 * A scan that does not run or ends early leaves an explicit gap. A directory outside a Git checkout has no scan and
 * no gap. A Git process whose exit is unconfirmed fails the read.
 */
export const readContextBriefLexicalEvidence = Effect.fn('contextBrief.lexicalEvidence')(function* (
  callerCwd: string,
  task: string,
  deadline: ReadDeadline,
) {
  // Identity words only remove words, so a task without patterns here has none later: no Git process starts.
  if (contextBriefLexicalPatterns(task).length === 0)
    return {gaps: [], hits: []} satisfies ContextBriefLexicalEvidenceV1;
  const command = yield* CommandExecutor;
  const system = yield* SystemInfo;
  const fs = yield* FileSystem.FileSystem;
  const environment = {
    ...system.environment(),
    GIT_TRACE: '0',
    GIT_TRACE2: '0',
    GIT_TRACE2_EVENT: '0',
    GIT_TRACE2_PERF: '0',
    GIT_TRACE_PERFORMANCE: '0',
    GIT_TRACE_SETUP: '0',
  };
  const remaining = yield* readDeadlineRemaining(deadline, 100);
  // A zero command timeout means no timeout, so an expired deadline never starts a process.
  if (remaining <= 0)
    return {gaps: [CONTEXT_BRIEF_LEXICAL_SCAN_DEADLINE_GAP], hits: []} satisfies ContextBriefLexicalEvidenceV1;
  const index = yield* command
    .execute(
      'git',
      [
        '--no-optional-locks',
        '-C',
        callerCwd,
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'index',
        '--git-common-dir',
      ],
      // English messages, so the reason for a failure can be read from standard error.
      {env: {...environment, LC_ALL: 'C'}, maxOutputBytes: 8_192, timeoutMs: Math.min(remaining, 1_000)},
    )
    .pipe(
      Effect.flatMap(result => {
        // Output lines: the index path, then the common Git directory of the main checkout.
        const [indexPath = '', commonDirectory] = EffectArray.map(
          EffectString.split(/\r?\n/u)(EffectString.trim(result.stdout)),
          EffectString.trim,
        );
        const identityWords = repositoryIdentityWords({
          ...(commonDirectory === undefined || commonDirectory.length === 0
            ? {}
            : {gitCommonDirectory: commonDirectory}),
        });
        // A checkout without an index has no tracked files yet.
        return fs.stat(indexPath).pipe(
          Effect.map(info => Number(info.size)),
          Effect.orElseSucceed(() => 0),
          Effect.map(bytes => ({bytes, identityWords}) as const),
        );
      }),
      Effect.catchIf(
        error => !isReadCleanupUnconfirmed(error),
        error =>
          Effect.succeed(
            !isCommandFailed(error)
              ? CONTEXT_BRIEF_LEXICAL_SCAN_UNAVAILABLE_GAP
              : contextBriefLexicalRevParseFailure(error.stderr),
          ),
      ),
    );
  if (index === 'not-a-checkout') return {gaps: [], hits: []} satisfies ContextBriefLexicalEvidenceV1;
  if (typeof index === 'string') return {gaps: [index], hits: []} satisfies ContextBriefLexicalEvidenceV1;
  const patterns = contextBriefLexicalPatterns(task, index.identityWords);
  if (patterns.length === 0) return {gaps: [], hits: []} satisfies ContextBriefLexicalEvidenceV1;
  const {explicit, words} = contextBriefLexicalTaskWords(task, index.identityWords);
  const left = yield* readDeadlineRemaining(deadline, 100);
  const scan = (pathspecs: readonly string[], timeoutMs: number) =>
    timeoutMs <= 0
      ? Effect.succeed<ScanOutcome>({kind: 'deadline'})
      : command
          .execute(
            'git',
            [
              '--no-optional-locks',
              '-c',
              'core.fsmonitor=false',
              '-c',
              'grep.column=false',
              '-c',
              'grep.fallbackToNoIndex=false',
              '-c',
              'color.grep=never',
              '-C',
              callerCwd,
              'grep',
              '-F',
              '-i',
              '-I',
              '-n',
              '-o',
              '-z',
              '--full-name',
              '--no-color',
              // Enough lines per file that one frequent pattern cannot hide a rarer one later in the same file.
              `--max-count=${CONTEXT_BRIEF_LEXICAL_MAXIMUM_LINES_PER_FILE}`,
              ...EffectArray.flatMap(patterns, pattern => ['-e', pattern]),
              '--',
              ...pathspecs,
            ],
            {env: environment, maxOutputBytes: CONTEXT_BRIEF_LEXICAL_OUTPUT_BYTES, timeoutMs},
          )
          .pipe(
            Effect.map((result): ScanOutcome => ({
              kind: 'matches',
              matches: parseContextBriefLexicalGrepOutput(result.stdout),
            })),
            Effect.catchIf(
              error => !isReadCleanupUnconfirmed(error),
              (error): Effect.Effect<ScanOutcome> =>
                Effect.succeed(
                  // `git grep` exits 1 when nothing matches.
                  isCommandFailed(error) && error.exitCode === 1
                    ? {kind: 'matches', matches: []}
                    : {kind: isTimedOut(error) ? 'deadline' : isOutputLimit(error) ? 'output-limit' : 'unavailable'},
                ),
            ),
          );
  const [config, code] = yield* Effect.all(
    [
      scan(CONTEXT_BRIEF_LEXICAL_CONFIG_PATHSPECS, Math.min(left, CONTEXT_BRIEF_LEXICAL_CONFIG_SCAN_MILLISECONDS)),
      // A scan of every tracked file in a very large repository competes with the other brief lanes for the CPU.
      index.bytes > CONTEXT_BRIEF_LEXICAL_CODE_SCAN_INDEX_BYTES
        ? Effect.succeed<ScanOutcome>({kind: 'skipped'})
        : scan([], Math.min(left, CONTEXT_BRIEF_LEXICAL_CODE_SCAN_MILLISECONDS)),
    ],
    {concurrency: 2},
  );
  const gaps = [
    ...(config.kind === 'matches' ? [] : [CONTEXT_BRIEF_LEXICAL_CONFIG_SCAN_GAP]),
    ...(code.kind === 'deadline'
      ? [CONTEXT_BRIEF_LEXICAL_CODE_SCAN_DEADLINE_GAP]
      : code.kind === 'output-limit'
        ? [CONTEXT_BRIEF_LEXICAL_CODE_SCAN_OUTPUT_GAP]
        : code.kind === 'unavailable'
          ? [CONTEXT_BRIEF_LEXICAL_CODE_SCAN_UNAVAILABLE_GAP]
          : code.kind === 'skipped'
            ? [CONTEXT_BRIEF_LEXICAL_CODE_SCAN_SKIPPED_GAP]
            : []),
  ];
  const matches = [
    ...(config.kind === 'matches' ? config.matches : []),
    ...(code.kind === 'matches' ? code.matches : []),
  ];
  return {
    gaps,
    hits: rankContextBriefLexicalHits(matches, [...explicit, ...words]),
  } satisfies ContextBriefLexicalEvidenceV1;
});
