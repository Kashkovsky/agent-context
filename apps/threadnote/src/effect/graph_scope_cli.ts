import {Array as EffectArray} from 'effect';
import {Console, Effect} from 'effect';
import {Command} from 'effect/cli';
import {uriSegment} from '@threadnote/workspace/manifest';
import {applicationError} from '@threadnote/platform/errors';
import {argument, boolean, defaultChoice, repeatedString} from './cli/flags.js';
import {SystemInfo} from '@threadnote/platform/system';
import {
  mutateManagerManifestProject,
  previewManagerManifestProjectGraphScope,
  readManagerManifestProject,
  readManagerWorksetCatalog,
  validateManagerProjectGraph,
} from '../manager/worksets.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {CliRuntimeRunner} from './cli.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

interface JsonOption {
  readonly json: boolean;
}

export function runCodeGraphScopeSet(
  config: RuntimeConfig,
  options: JsonOption & {
    readonly closure: 'dependencies';
    readonly include: readonly string[];
    readonly project: string;
    readonly roots: readonly string[];
  },
) {
  return Effect.gen(function* () {
    const graph = yield* Effect.try({
      try: () =>
        validateManagerProjectGraph({closure: options.closure, include: options.include, roots: options.roots}),
      catch: cause => applicationError('set graph scope', cause),
    });
    const catalog = yield* readManagerWorksetCatalog(config);
    const project = yield* readManagerManifestProject(config, options.project).pipe(
      Effect.map(value => ({_tag: 'Found' as const, value})),
      Effect.catchIf(
        error => 'code' in error && error.code === 'project-not-found',
        () => Effect.succeed({_tag: 'Missing' as const}),
      ),
    );
    if (project._tag === 'Missing') {
      const system = yield* SystemInfo;
      const result = yield* mutateManagerManifestProject(config, {
        expectedRevision: catalog.revision,
        graph,
        name: options.project,
        operation: 'create',
        path: system.currentDirectory(),
        seed: [],
        uri: `threadnote://resources/repos/${uriSegment(options.project)}`,
      });
      yield* renderMutation(result.changed, 'created', options.project, options.json, result.warnings);
      return;
    }
    const result = yield* mutateManagerManifestProject(config, {
      expectedRevision: catalog.revision,
      graph,
      name: project.value.name,
      operation: 'update',
      path: project.value.path,
      project: project.value.name,
      seed: project.value.seed,
      uri: project.value.uri,
    });
    yield* renderMutation(result.changed, 'set', project.value.name, options.json, result.warnings);
  });
}

export function runCodeGraphScopeClear(
  config: RuntimeConfig,
  options: JsonOption & {readonly confirm: boolean; readonly project: string},
) {
  return Effect.gen(function* () {
    if (!options.confirm)
      return yield* applicationError('clear graph scope', new Error('Refusing to clear without --confirm.'));
    const [catalog, project] = yield* Effect.all([
      readManagerWorksetCatalog(config),
      readManagerManifestProject(config, options.project),
    ]);
    const result = yield* mutateManagerManifestProject(config, {
      clearGraph: true,
      expectedRevision: catalog.revision,
      name: project.name,
      operation: 'update',
      path: project.path,
      project: project.name,
      seed: project.seed,
      uri: project.uri,
    });
    yield* renderMutation(result.changed, 'cleared', project.name, options.json, result.warnings);
  });
}

export function runCodeGraphScopePreview(config: RuntimeConfig, options: JsonOption & {readonly project: string}) {
  return Effect.gen(function* () {
    const preview = yield* previewManagerManifestProjectGraphScope(config, options.project);
    if (options.json) {
      yield* Console.log(JSON.stringify(preview));
      return;
    }
    yield* Console.log(
      EffectArray.join(
        EffectArray.filter(
          [
            `Graph scope preview: ${preview.project.name}`,
            `Source: ${preview.repository.displayName} @ ${Effect2.pipe(preview.repository.commit, EffectString.slice(0, 12))}${preview.repository.dirty ? ' + worktree changes' : ''}`,
            `Roots: ${preview.scope.roots.length === 0 ? 'full repository' : EffectArray.join(preview.scope.roots, ', ')}`,
            `Root components: ${preview.scope.rootComponents.length === 0 ? 'all discovered components' : EffectArray.join(preview.scope.rootComponents, ', ')}`,
            `Dependency components: ${preview.scope.dependencyComponents.length || 'none'}`,
            `Included: ${preview.inventory.included.files} file(s) · ${preview.inventory.included.bytes} bytes`,
            `Excluded by scope: ${preview.inventory.excluded.files} file(s) · ${preview.inventory.excluded.bytes} bytes`,
            `Completeness: ${preview.scope.completeness}`,
            preview.scope.diagnostics.length === 0
              ? undefined
              : `Diagnostics: ${EffectArray.join(preview.scope.diagnostics, ' ')}`,
            'Preview only: this command is read-only and does not index or mutate graph state.',
          ],
          (line): line is string => line !== undefined,
        ),
        '\n',
      ),
    );
  });
}

export function makeCodeGraphScopeCommand(withRuntime: CliRuntimeRunner, json: ReturnType<typeof boolean>) {
  const set = Command.make(
    'set',
    {
      closure: defaultChoice('closure', ['dependencies'], 'Dependency closure policy', 'dependencies'),
      include: repeatedString('include', 'Additional repository-relative path to include; repeat for multiple'),
      json,
      project: argument('project', 'Threadnote project name'),
      roots: repeatedString('root', 'Repository-relative component root; repeat for multiple'),
    },
    options => withRuntime(config => runCodeGraphScopeSet(config, options)),
  ).pipe(
    Command.withDescription(
      'Configure a project graph scope, creating the project at the current repository when needed (remove it with `threadnote project delete <project> --confirm`); does not index',
    ),
  );
  const clear = Command.make(
    'clear',
    {
      confirm: boolean(
        'confirm',
        'Required: remove this project graph scope and return to full-repository configuration',
      ),
      json,
      project: argument('project', 'Threadnote project name'),
    },
    options => withRuntime(config => runCodeGraphScopeClear(config, options)),
  ).pipe(
    Command.withDescription(
      'Remove a project graph scope but keep the project (requires --confirm); `threadnote project delete <project> --confirm` removes the project',
    ),
  );
  const preview = Command.make('preview', {json, project: argument('project', 'Threadnote project name')}, options =>
    withRuntime(config => runCodeGraphScopePreview(config, options)),
  ).pipe(Command.withDescription('Resolve a project graph scope without indexing, storing, or routing queries'));
  return Command.make('scope').pipe(
    Command.withDescription('Configure and preview optional per-project graph scope definitions'),
    Command.withSubcommands([set, preview, clear]),
  );
}

function renderMutation(
  changed: boolean,
  operation: 'set' | 'created' | 'cleared',
  project: string,
  json: boolean,
  warnings: readonly string[],
) {
  if (json) return Console.log(JSON.stringify({changed, operation, project, version: 1, warnings}));
  return Effect.gen(function* () {
    yield* Console.log(
      `${
        operation === 'created'
          ? 'Created project and graph scope for'
          : operation === 'set'
            ? 'Updated graph scope for'
            : 'Cleared graph scope for'
      } ${project}${changed ? '' : ' (no changes)'}.`,
    );
    if (operation === 'created') {
      yield* Console.log(`Remove this project and its scope with \`threadnote project delete ${project} --confirm\`.`);
    }
    for (const warning of warnings) yield* Console.log(`WARN ${warning}`);
  });
}
