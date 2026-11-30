import * as ts from 'typescript/ast';
import {DiagnosticCategory, ModuleKind} from 'typescript/async';
import type {TypeScriptSyntaxSession} from '../../tools/workspace/typescript-syntax.js';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
const PYTHON_METADATA_SOURCES = new Set([
  'apps/threadnote/src/migration/legacy-installations.ts',
  // Maps file extensions and host catalog slots to semantic languages for navigation; it runs no command.
  'apps/threadnote/src/context_brief/navigation_semantic_adapter.ts',
  'packages/graph/src/languages/catalog.generated.ts',
  'packages/graph/src/languages/generic/definitions.ts',
  // Navigation write proofs for the Python language pack: pack identity, builtin open modes and spans.
  'packages/graph/src/languages/python/navigation_facts.ts',
  'packages/graph/src/navigation_facts.ts',
  'packages/graph/src/query/navigation_facts.ts',
  'packages/graph/src/types.ts',
  'packages/graph/src/languages/tree_sitter_assets.ts',
  'packages/manager/src/memory_editor_languages.ts',
]);
const SEMANTIC_PYTHON_CATALOG_SOURCE = 'apps/threadnote/src/effect/semantic_cli.ts';
const SEMANTIC_PYTHON_HOST_CATALOG_SOURCE = 'apps/threadnote/src/semantic/host_catalog.ts';
const SEMANTIC_PYTHON_METADATA_SOURCES = new Set([
  SEMANTIC_PYTHON_CATALOG_SOURCE,
  SEMANTIC_PYTHON_HOST_CATALOG_SOURCE,
  'apps/threadnote/src/semantic/doctor.ts',
  'apps/threadnote/src/semantic/coordinator.ts',
  'apps/threadnote/src/semantic/provider.ts',
  'apps/threadnote/src/semantic/providers/python.ts',
  'apps/threadnote/src/semantic/providers/python_project.ts',
]);
const TYPESCRIPT_SEMANTIC_PROVIDER_SOURCE = 'apps/threadnote/src/semantic/providers/typescript.ts';
const SEMANTIC_VERIFIER_SOURCE = 'apps/threadnote/src/semantic/readiness_jobs.ts';
const PYTHON_PROJECT_SOURCE = 'apps/threadnote/src/semantic/providers/python_project.ts';
const WINDOWS_PROVIDER_SCRATCH_SOURCE = 'apps/threadnote/src/semantic/providers/windows_scratch.ts';
const PYTHON_CAPSULE_SHA256 = '5ab754fcb4b17d6af3f9a04274a8da38caa9e9643ca57c188f5f673b3d7d4abf';
// Bind marker allocation, descriptor identities, preload publication and retained readback.
const PYTHON_WINDOWS_PUBLISHER_SHA256 = 'f63be134b8e9d5648fd92b66b4e7284937400781a81d3e47883c375d7932ee54';
// Bind both scratch routes through the complete launch and readiness return object.
const PYTHON_PUBLICATION_ROUTE_SHA256 = 'e634f18243df5c2a750d8d10bb7352ea8cc662f7ad6838487624bf9d8878c12e';
const PYTHON_EFFECT_IMPORT = "import {Effect, FileSystem, Option, Path, Schema} from 'effect';";
const PYTHON_IMPORTS = new Set([
  "import {Digest as EffectDigest} from 'effect/crypto';",
  "import {isJsonObject} from '@threadnote/platform/json';",
  "import {sha256HexSync} from '@threadnote/platform/sha256';",
  `import {
  runtimeAssertPrivateWriterDirectoryCurrent,
  runtimeClosePrivateWriterDirectory,
  runtimeCurrentPlatform,
  runtimeOpenPrivateWriterDirectory,
  runtimePublishPrivateWriterFile,
  runtimeRetainWindowsPrivateWriterFiles,
  type RuntimePrivateWriterDirectory,
  type RuntimeWriterIdentity,
} from '@threadnote/platform/system';`,
  "import * as EffectArray from 'effect/Array';",
  "import * as EffectRecord from 'effect/Record';",
  "import * as EffectString from 'effect/String';",
  PYTHON_EFFECT_IMPORT,
  "import {parse as parseJsonc, type ParseError} from 'jsonc-parser';",
  "import {parse as parseToml} from 'smol-toml';",
  "import {Digest, Identifier} from '@threadnote/semantic/contracts';",
  "import {boundedFileDigest, readBoundedText, semanticTreeDigest} from '../fingerprint.js';",
  "import {LspFault} from '../lsp_transport.js';",
  `import {
  makeWindowsProviderScratch,
  releaseWindowsProviderScratch,
  windowsProviderScratchDrained,
  type WindowsProviderScratchOwner,
} from './windows_scratch.js';`,
]);
const PYTHON_PRIVATE_PUBLICATION_BINDINGS = new Set([
  'markerProjection',
  'publishWindowsPythonFiles',
  'makeWindowsProviderScratch',
  'releaseWindowsProviderScratch',
  'windowsProviderScratchDrained',
  'runtimeAssertPrivateWriterDirectoryCurrent',
  'runtimeClosePrivateWriterDirectory',
  'runtimeOpenPrivateWriterDirectory',
  'runtimePublishPrivateWriterFile',
  'runtimeRetainWindowsPrivateWriterFiles',
  'native',
  'protectedFiles',
  'readPrivate',
  'verifyBootstrap',
  'readMarker',
]);

async function windowsScratchResidual(session: TypeScriptSyntaxSession, source: string): Promise<string> {
  return session.withSourceFile({fileName: WINDOWS_PROVIDER_SCRATCH_SOURCE, text: source}, file => {
    const declarations = EffectArray.flatMap(file.statements, statement =>
      ts.isVariableStatement(statement) ? statement.declarationList.declarations : [],
    );
    const owners = EffectArray.filter(
      declarations,
      declaration => declaration.name.getText(file) === 'makeWindowsProviderScratch',
    );
    const call = owners.length === 1 ? owners[0].initializer : undefined;
    if (
      !call ||
      !ts.isCallExpression(call) ||
      call.expression.getText(file) !== "Effect.fn('semantic.makeWindowsProviderScratch')"
    )
      return source;
    const program = call.arguments[0];
    const prefix =
      program && ts.isFunctionExpression(program) && program.asteriskToken ? program.parameters[1] : undefined;
    if (!prefix?.type || prefix.name.getText(file) !== 'prefix' || prefix.type.getText(file) !== "'go' | 'python'")
      return source;
    return EffectString.slice(0, prefix.type.getStart(file))(source) + EffectString.slice(prefix.type.end)(source);
  });
}

/** One reviewed generated program, not an exception for arbitrary code in this module. */
async function pythonResidualSource(session: TypeScriptSyntaxSession, source: string): Promise<string | undefined> {
  return session.withSourceFileAndTranspile(
    {fileName: PYTHON_PROJECT_SOURCE, text: source, scriptKind: ts.ScriptKind.TS},
    {reportDiagnostics: true, compilerOptions: {target: ts.ScriptTarget.ESNext, module: ModuleKind.ESNext}},
    (file, parsed) => {
      if (
        parsed.diagnostics &&
        EffectArray.some(parsed.diagnostics, item => Number(item.category) === Number(DiagnosticCategory.Error))
      )
        return undefined;
      const variables: ts.VariableDeclaration[] = [],
        functions: ts.FunctionDeclaration[] = [],
        windowsPublishers: ts.FunctionDeclaration[] = [],
        calls: ts.CallExpression[] = [],
        runtimeArguments: ts.PropertyAssignment[] = [];
      let invalid = false;
      const visit = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) variables.push(node);
        if (ts.isFunctionDeclaration(node) && node.name?.text === 'pythonProviderBootstrap') functions.push(node);
        if (ts.isFunctionDeclaration(node) && node.name?.text === 'publishWindowsPythonFiles')
          windowsPublishers.push(node);
        if (ts.isCallExpression(node)) calls.push(node);
        if (ts.isPropertyAssignment(node) && node.name.getText(file) === 'runtimeArguments')
          runtimeArguments.push(node);
        node.forEachChild(visit);
      };
      visit(file);
      const named = (name: string) =>
        EffectArray.filter(variables, node => ts.isIdentifier(node.name) && node.name.text === name);
      const path = named('pathProbe'),
        version = named('versionProbe');
      if (path.length !== 1 || version.length !== 1 || functions.length !== 1 || windowsPublishers.length !== 1)
        return undefined;
      const pathStatement = path[0].parent.parent,
        versionStatement = version[0].parent.parent,
        generator = functions[0],
        windowsPublisher = windowsPublishers[0];
      const position = EffectOption.getOrElse(
        EffectArray.findFirstIndex(file.statements, statement => statement === pathStatement),
        () => -1,
      );
      if (
        !ts.isVariableStatement(pathStatement) ||
        !ts.isVariableStatement(versionStatement) ||
        position < 0 ||
        file.statements[position + 1] !== versionStatement ||
        generator.parent !== file ||
        windowsPublisher.parent !== file ||
        !(path[0].parent.flags & ts.NodeFlags.Const) ||
        !(version[0].parent.flags & ts.NodeFlags.Const)
      )
        return undefined;
      // AST .end excludes the final newline; CRLF was normalized once by the caller.
      const start = pathStatement.getStart(file),
        end = generator.end;
      if (sha256HexSync(EffectString.slice(start, end)(source)) !== PYTHON_CAPSULE_SHA256) return undefined;
      const publisherStart = windowsPublisher.getStart(file);
      if (
        sha256HexSync(EffectString.slice(publisherStart, windowsPublisher.end)(source)) !==
        PYTHON_WINDOWS_PUBLISHER_SHA256
      )
        return undefined;
      const make = named('makePythonProject');
      if (make.length !== 1 || !make[0].initializer || !ts.isCallExpression(make[0].initializer)) return undefined;
      const makeStatement = make[0].parent.parent;
      if (
        !ts.isVariableStatement(makeStatement) ||
        makeStatement.parent !== file ||
        !(make[0].parent.flags & ts.NodeFlags.Const) ||
        !EffectArray.some(makeStatement.modifiers ?? [], modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) ||
        make[0].initializer.expression.getText(file) !== "Effect.fn('semantic.makePythonProject')" ||
        make[0].initializer.arguments.length !== 1
      )
        return undefined;
      const program = make[0].initializer.arguments[0];
      if (
        !program ||
        !ts.isFunctionExpression(program) ||
        !program.asteriskToken ||
        !program.body ||
        program.parameters.length !== 1 ||
        program.parameters[0].name.getText(file) !== 'options'
      )
        return undefined;
      const directDeclaration = (node: ts.VariableDeclaration) =>
        ts.isVariableStatement(node.parent.parent) && node.parent.parent.parent === program.body;
      const allSources = named('source');
      const generated = EffectArray.filter(allSources, directDeclaration),
        payload = named('payload');
      if (
        allSources.length !== 2 ||
        generated.length !== 1 ||
        payload.length !== 1 ||
        !generated[0].initializer ||
        !payload[0].initializer ||
        payload[0].initializer.getText(file) !== '{path: roots, prefix: metadata.prefix, version: metadata.version}'
      )
        return undefined;
      const directConst = (node: ts.VariableDeclaration) =>
        directDeclaration(node) && !!(node.parent.flags & ts.NodeFlags.Const);
      if (!directConst(generated[0]) || !directConst(payload[0])) return undefined;
      const pathBindings = named('path');
      const pathBinding = pathBindings[0];
      if (
        pathBindings.length !== 1 ||
        !directConst(pathBinding) ||
        pathBinding.parent.parent.getText(file) !== 'const path = yield* Path.Path;' ||
        !EffectArray.some(
          file.statements,
          statement => ts.isImportDeclaration(statement) && statement.getText(file) === PYTHON_EFFECT_IMPORT,
        )
      )
        return undefined;
      const pathBindingStart = pathBinding.getStart(file);
      const generation = EffectArray.filter(calls, node => node.expression.getText(file) === 'pythonProviderBootstrap');
      const posixGeneration = generated[0].initializer;
      const windowsGeneration = EffectArray.findFirst(
        generation,
        node => node.pos >= publisherStart && node.end <= windowsPublisher.end,
      );
      if (
        generation.length !== 2 ||
        !ts.isBinaryExpression(posixGeneration) ||
        posixGeneration.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken ||
        posixGeneration.left.getText(file) !== 'protectedFiles?.source' ||
        !ts.isCallExpression(posixGeneration.right) ||
        posixGeneration.right.getText(file) !== 'pythonProviderBootstrap(payload, launcher, directory)' ||
        EffectOption.isNone(windowsGeneration)
      )
        return undefined;
      const posixCall = posixGeneration.right,
        windowsCall = windowsGeneration.value;
      const publications = EffectArray.filter(
        calls,
        node => ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'writeFileString',
      );
      if (
        publications.length !== 1 ||
        publications[0].getText(file) !== "fs.writeFileString(bootstrap, source, {flag: 'wx', mode: 0o600})" ||
        !ts.isYieldExpression(publications[0].parent) ||
        !ts.isExpressionStatement(publications[0].parent.parent)
      )
        return undefined;
      const publicationGuard = publications[0].parent.parent.parent;
      if (
        !ts.isIfStatement(publicationGuard) ||
        publicationGuard.parent !== program.body ||
        publicationGuard.expression.getText(file) !== '!readPrivate' ||
        publicationGuard.thenStatement !== publications[0].parent.parent ||
        publicationGuard.elseStatement
      )
        return undefined;
      if (
        runtimeArguments.length !== 1 ||
        runtimeArguments[0].initializer.getText(file) !== "['--require', bootstrap]" ||
        !ts.isObjectLiteralExpression(runtimeArguments[0].parent) ||
        !ts.isReturnStatement(runtimeArguments[0].parent.parent) ||
        runtimeArguments[0].parent.parent.parent !== program.body
      )
        return undefined;
      const statementPosition = (node: ts.Node) =>
        EffectOption.getOrElse(
          EffectArray.findFirstIndex(program.body.statements, statement => statement === node),
          () => -1,
        );
      const sourcePosition = statementPosition(generated[0].parent.parent),
        publicationPosition = statementPosition(publicationGuard),
        returnPosition = statementPosition(runtimeArguments[0].parent.parent);
      if (sourcePosition < 0 || publicationPosition <= sourcePosition || returnPosition <= publicationPosition)
        return undefined;
      const directory = EffectArray.filter(named('directory'), directDeclaration);
      if (directory.length !== 1) return undefined;
      const routeStart = directory[0].parent.parent.getStart(file),
        routeEnd = runtimeArguments[0].parent.end;
      if (
        routeStart <= pathBinding.end ||
        sha256HexSync(EffectString.slice(routeStart, routeEnd)(source)) !== PYTHON_PUBLICATION_ROUTE_SHA256
      )
        return undefined;
      const insideRoute = (node: ts.Node) => node.pos >= routeStart && node.end <= routeEnd;
      const scratch = EffectArray.filter(calls, node => node.expression.getText(file) === 'makeWindowsProviderScratch');
      const prefix = scratch.length === 1 && insideRoute(scratch[0]) ? scratch[0].arguments[1] : undefined;
      if (!prefix || !ts.isStringLiteral(prefix) || prefix.text !== 'python') return undefined;
      const concreteName = (expression: ts.Expression): string | undefined => {
        if (ts.isParenthesizedExpression(expression)) return concreteName(expression.expression);
        if (ts.isIdentifier(expression)) return expression.text;
        if (ts.isPropertyAccessExpression(expression)) {
          const parent = concreteName(expression.expression);
          return parent === undefined ? undefined : parent + '.' + expression.name.text;
        }
        return undefined;
      };
      const checkResidual = (node: ts.Node): void => {
        if (node.pos >= start && node.end <= end) return;
        if (ts.isImportDeclaration(node) && !PYTHON_IMPORTS.has(node.getText(file))) invalid = true;
        // Close only the reviewed generator/JSON dependencies. No alternative binding or alias is admitted.
        if (ts.isIdentifier(node)) {
          if (
            node.text === 'pythonProviderBootstrap' &&
            node !== generator.name &&
            node !== posixCall.expression &&
            node !== windowsCall.expression
          )
            invalid = true;
          if (
            PYTHON_PRIVATE_PUBLICATION_BINDINGS.has(node.text) &&
            !ts.isImportSpecifier(node.parent) &&
            !insideRoute(node) &&
            (node.pos < publisherStart || node.end > windowsPublisher.end)
          )
            invalid = true;
          if (
            node.text === 'Path' &&
            !ts.isImportSpecifier(node.parent) &&
            !insideRoute(node) &&
            (node.pos < pathBindingStart || node.end > pathBinding.end)
          ) {
            const tag = node.parent;
            if (
              !ts.isPropertyAccessExpression(tag) ||
              !ts.isCallExpression(tag.parent) ||
              tag.parent.getText(file) !== 'Effect.provideService(Path.Path, path)'
            )
              invalid = true;
          }
          // This closed owner has no global-object dependency outside the pinned capsule.
          // Reject aliases as well as direct replacement of its JSON intrinsic.
          if (['globalThis', 'global', 'self', 'window'].includes(node.text)) invalid = true;
          if (node.text === 'makePythonProject' && node !== make[0].name) invalid = true;
          if (node.text === 'pathProbe' || node.text === 'versionProbe') invalid = true;
          if (node.text === 'JSON') {
            const member = node.parent;
            if (
              !ts.isPropertyAccessExpression(member) ||
              member.expression !== node ||
              member.questionDotToken ||
              !['parse', 'stringify'].includes(member.name.text) ||
              !ts.isCallExpression(member.parent) ||
              member.parent.expression !== member ||
              member.parent.questionDotToken
            )
              invalid = true;
          }
        }
        if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
          const expression = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
          const name = concreteName(expression) ?? '';
          // Concrete declared negative forms only; this is not a JavaScript sandbox.
          if (
            expression.kind === ts.SyntaxKind.ImportKeyword ||
            [
              'require',
              'eval',
              'Function',
              'Bun.spawn',
              'Bun.spawnSync',
              'Bun.$',
              'globalThis.eval',
              'globalThis.Function',
            ].includes(name) ||
            EffectString.startsWith('process.')(name) ||
            EffectString.startsWith('globalThis.process.')(name) ||
            EffectString.startsWith('module.require')(name) ||
            EffectString.startsWith('require.')(name)
          )
            invalid = true;
        }
        if (
          ts.isBinaryExpression(node) &&
          ts.isIdentifier(node.left) &&
          ['source', 'pythonProviderBootstrap', 'pathProbe', 'versionProbe'].includes(node.left.text) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        )
          invalid = true;
        node.forEachChild(checkResidual);
      };
      checkResidual(file);
      if (invalid) return undefined;
      return (
        EffectString.slice(0, start)(source) +
        EffectString.slice(end, prefix.getStart(file))(source) +
        EffectString.slice(prefix.end)(source)
      );
    },
  );
}

// Retained ownership metadata permits explicit replacement of installed old packs.
// Native workflows must never probe or execute an interpreter.
const HISTORICAL_WORKFLOW_PREREQUISITES =
  "const historicalPrerequisites = {python: '>=3.10', commands: ['threadnote', 'git', 'rg'], prCommands: ['gh']};";
const HISTORICAL_WORKFLOW_DIAGNOSTIC =
  "'Retained Python workflow ownership is recognized. Explicitly update or repair these workflows before running them.'";

export async function hasUndeclaredPythonRuntimeReference(
  session: TypeScriptSyntaxSession,
  relativePath: string,
  content: string,
): Promise<boolean> {
  if (PYTHON_METADATA_SOURCES.has(relativePath)) return false;
  let source = Effect.pipe(content, EffectString.replaceAll('\r\n', '\n'));
  if (relativePath === SEMANTIC_VERIFIER_SOURCE) {
    // The verifier selects the configured Node server from the private catalog.
    source = Effect.pipe(
      source,
      EffectString.replace("SemanticHostCatalog['nativeCandidate' | 'python' | 'go' | 'rust' | 'java']", ''),
      EffectString.replace("id === 'basedpyright'\n        ? bootstrap.python", ''),
    );
  }
  if (relativePath === TYPESCRIPT_SEMANTIC_PROVIDER_SOURCE) {
    // Consume only the exact language-label rejection; keep the generic residual scan for commands.
    source = EffectString.replace("l === 'python'", '')(source);
    return /\bpython(?:\d+(?:\.\d+)*)?\b/i.test(source);
  }
  if (relativePath === PYTHON_PROJECT_SOURCE) {
    const residual = await pythonResidualSource(session, source);
    if (residual === undefined) return true;
    source = residual;
  }
  if (relativePath === WINDOWS_PROVIDER_SCRATCH_SOURCE) source = await windowsScratchResidual(session, source);
  if (SEMANTIC_PYTHON_METADATA_SOURCES.has(relativePath)) {
    // These modules describe a language served by pinned Node, not an interpreter dependency.
    // Consume only the existing protocol literals; added interpreter command literals still fail.
    source =
      relativePath === SEMANTIC_PYTHON_CATALOG_SOURCE
        ? EffectString.replace("languages: ['python']", '')(source)
        : relativePath === SEMANTIC_PYTHON_HOST_CATALOG_SOURCE
          ? EffectString.replace("slot: 'python'", '')(source)
          : Effect.pipe(
              source,
              EffectString.replaceAll(/\b(?:language|l)\s*===\s*'python'/gu, ''),
              EffectString.replaceAll(/\blanguage:\s*'python'/gu, ''),
              EffectString.replace("'candidate' | 'python' |", ''),
              EffectString.replace("  'python',", ''),
              EffectString.replace("'Experimental Python static-environment profile'", ''),
            );
    return /['"`][^'"`\r\n]*\bpython(?:\d+(?:\.\d+)*)?(?:\.exe)?(?=\s|['"`;&|<>])/iu.test(source);
  }
  if (relativePath === 'apps/threadnote/src/dev_skills/manifest.ts') {
    source = Effect.pipe(
      source,
      EffectString.replace(HISTORICAL_WORKFLOW_PREREQUISITES, ''),
      EffectString.replace(HISTORICAL_WORKFLOW_DIAGNOSTIC, ''),
    );
  }
  return /\bpython(?:\d+(?:\.\d+)*)?\b/i.test(source);
}
