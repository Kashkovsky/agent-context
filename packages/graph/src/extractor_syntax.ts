import type * as ts from 'typescript/ast';
import {Array as EffectArray, Predicate} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import type {CodeGraphSpan, CodeGraphSymbol} from './types.js';

export function typeScriptDeclarationArity(compiler: typeof ts, node: ts.Node): number | undefined {
  if (
    compiler.isFunctionDeclaration(node) ||
    compiler.isMethodDeclaration(node) ||
    compiler.isMethodSignatureDeclaration(node) ||
    compiler.isGetAccessorDeclaration(node) ||
    compiler.isSetAccessorDeclaration(node) ||
    compiler.isConstructorDeclaration(node)
  ) {
    return node.parameters.length;
  }
  if (isFunctionValuedDeclaration(compiler, node)) return node.initializer.parameters.length;
  return undefined;
}

/** A variable or class property whose initializer is an arrow function or function expression. */
export function isFunctionValuedDeclaration(
  compiler: typeof ts,
  node: ts.Node,
): node is (ts.VariableDeclaration | ts.PropertyDeclaration) & {
  readonly initializer: ts.ArrowFunction | ts.FunctionExpression;
} {
  return (
    (compiler.isVariableDeclaration(node) || compiler.isPropertyDeclaration(node)) &&
    node.initializer !== undefined &&
    (compiler.isArrowFunction(node.initializer) || compiler.isFunctionExpression(node.initializer))
  );
}

export type TypeScriptMemberSide = 'instance' | 'static';

/**
 * The class declaration and member side that `this` denotes at `node`. Arrow functions keep the enclosing binding; any
 * other function, a computed member name or a decorator binds `this` elsewhere.
 */
export function thisBinding(
  compiler: typeof ts,
  node: ts.Node,
): {readonly classNode: ts.ClassDeclaration; readonly side: TypeScriptMemberSide} | undefined {
  for (let current = node.parent; current && !compiler.isSourceFile(current); current = current.parent) {
    if (compiler.isArrowFunction(current)) continue;
    if (compiler.isComputedPropertyName(current) || compiler.isDecorator(current)) return undefined;
    const side = classMemberSide(compiler, current);
    if (side !== undefined)
      return compiler.isClassDeclaration(current.parent) ? {classNode: current.parent, side} : undefined;
    if (
      compiler.isFunctionLikeDeclaration(current) ||
      compiler.isClassDeclaration(current) ||
      compiler.isClassExpression(current)
    )
      return undefined;
  }
  return undefined;
}

/** The side of a direct class member (method, accessor, constructor, property or static block), if it is one. */
export function classMemberSide(compiler: typeof ts, node: ts.Node): TypeScriptMemberSide | undefined {
  if (!node.parent || !(compiler.isClassDeclaration(node.parent) || compiler.isClassExpression(node.parent)))
    return undefined;
  if (compiler.isClassStaticBlockDeclaration(node)) return 'static';
  if (compiler.isConstructorDeclaration(node)) return 'instance';
  if (
    compiler.isMethodDeclaration(node) ||
    compiler.isGetAccessorDeclaration(node) ||
    compiler.isSetAccessorDeclaration(node) ||
    compiler.isPropertyDeclaration(node)
  )
    return hasModifier(compiler, node, compiler.ModifierFlags.Static, compiler.SyntaxKind.StaticKeyword)
      ? 'static'
      : 'instance';
  return undefined;
}

export function isTypeScriptCallableImplementation(compiler: typeof ts, node: ts.Node): boolean {
  if (
    compiler.isFunctionDeclaration(node) ||
    compiler.isMethodDeclaration(node) ||
    compiler.isGetAccessorDeclaration(node) ||
    compiler.isSetAccessorDeclaration(node) ||
    compiler.isConstructorDeclaration(node)
  ) {
    return node.body !== undefined;
  }
  return isFunctionValuedDeclaration(compiler, node);
}

export function declarationKind(compiler: typeof ts, node: ts.Node): string {
  if (compiler.isClassDeclaration(node)) return 'class';
  if (compiler.isInterfaceDeclaration(node)) return 'interface';
  if (compiler.isTypeAliasDeclaration(node)) return 'type';
  if (compiler.isEnumDeclaration(node)) return 'enum';
  return 'function';
}

export function hasExportModifier(compiler: typeof ts, node: ts.Node): boolean {
  return hasModifier(compiler, node, compiler.ModifierFlags.Export, compiler.SyntaxKind.ExportKeyword);
}

function hasModifier(compiler: typeof ts, node: ts.Node, flag: ts.ModifierFlags, keyword: ts.SyntaxKind): boolean {
  if ('modifierFlags' in node && typeof node.modifierFlags === 'number') return (node.modifierFlags & flag) !== 0;
  return (
    'modifiers' in node &&
    EffectArray.isArray(node.modifiers) &&
    EffectArray.some(node.modifiers, modifier => Predicate.isObject(modifier) && modifier.kind === keyword)
  );
}

export function isTypeOnlyImport(compiler: typeof ts, clause: ts.ImportClause): boolean {
  return (
    clause.phaseModifier === compiler.SyntaxKind.TypeKeyword || ('isTypeOnly' in clause && clause.isTypeOnly === true)
  );
}

export function propertyName(compiler: typeof ts, name: ts.PropertyName): string | undefined {
  return compiler.isIdentifier(name) || compiler.isStringLiteralLikeNode(name) || compiler.isNumericLiteral(name)
    ? name.text
    : undefined;
}

export function heritageTargetName(
  compiler: typeof ts,
  type: ts.HeritageClause['types'][number],
  localBindings: ReadonlyMap<ts.Node, ReadonlySet<string>>,
): string | undefined {
  const qualified = dottedEntityName(
    compiler,
    compiler.isExpressionWithTypeArguments(type) ? type.expression : type.typeName,
  );
  if (qualified !== undefined && Effect.pipe(qualified, EffectString.includes('.'))) return qualified;
  if (compiler.isExpressionWithTypeArguments(type))
    return relationshipExpressionName(compiler, type.expression, localBindings);
  return compiler.isIdentifier(type.typeName)
    ? relationshipExpressionName(compiler, type.typeName, localBindings)
    : `property.${type.typeName.right.text}`;
}

/** Joins an identifier, property access, or qualified name chain such as `a.b.C`; undefined for other shapes. */
function dottedEntityName(compiler: typeof ts, node: ts.Node): string | undefined {
  if (compiler.isIdentifier(node)) return node.text;
  if (compiler.isPropertyAccessExpression(node)) {
    const head = dottedEntityName(compiler, node.expression);
    return head === undefined || !compiler.isIdentifier(node.name) ? undefined : `${head}.${node.name.text}`;
  }
  if (compiler.isQualifiedName(node)) {
    const head = dottedEntityName(compiler, node.left);
    return head === undefined ? undefined : `${head}.${node.right.text}`;
  }
  return undefined;
}

/**
 * Maps a dotted heritage, call, or construct target such as `ns.Base`, `ns.fn`, or `ns.inner.Base` to the member
 * imported through a namespace binding (`import * as ns` or `import ns = require()`). The member keeps its namespace
 * path (`inner.Base`), which is its qualified name in the target module.
 */
export function namespaceMemberImport(
  relation: string,
  targetName: string,
  imports: ReadonlyMap<string, {readonly imported: string; readonly specifier: string}> | undefined,
): {readonly imported: string; readonly specifier: string} | undefined {
  if (imports === undefined || !['calls', 'constructs', 'extends', 'implements'].includes(relation)) return undefined;
  const [head, ...path] = Effect.pipe(targetName, EffectString.split('.'));
  const namespace = imports.get(head);
  if (namespace?.imported !== '*' || path.length === 0 || EffectArray.some(path, segment => segment === ''))
    return undefined;
  return {imported: EffectArray.join(path, '.'), specifier: namespace.specifier};
}

export function relationshipExpressionName(
  compiler: typeof ts,
  expression: ts.Expression,
  localBindings: ReadonlyMap<ts.Node, ReadonlySet<string>>,
): string | undefined {
  const name = expressionName(compiler, expression);
  if (!name || !compiler.isIdentifier(expression)) return name;
  for (let scope: ts.Node | undefined = expression.parent; scope; scope = scope.parent) {
    if (localBindings.get(scope)?.has(expression.text)) return locallyBoundTarget(expression.text);
    if (compiler.isSourceFile(scope)) break;
  }
  return name;
}

export function collectLocalBindings(
  compiler: typeof ts,
  sourceFile: ts.SourceFile,
): ReadonlyMap<ts.Node, ReadonlySet<string>> {
  const bindings = new Map<ts.Node, Set<string>>();
  const add = (scope: ts.Node | undefined, name: ts.BindingName | undefined) => {
    if (!scope || !name) return;
    const values = bindings.get(scope) ?? new Set<string>();
    collectBindingNames(compiler, name, values);
    bindings.set(scope, values);
  };
  const visit = (node: ts.Node): void => {
    if (compiler.isParameterDeclaration(node)) {
      add(nearestFunctionScope(compiler, node.parent), node.name);
    } else if (compiler.isVariableDeclaration(node) && !compiler.isCatchClause(node.parent)) {
      const list = compiler.isVariableDeclarationList(node.parent) ? node.parent : undefined;
      const blockScoped = (list?.flags ?? 0) & compiler.NodeFlags.BlockScoped;
      add(
        blockScoped ? nearestBlockScope(compiler, node.parent) : nearestFunctionScope(compiler, node.parent),
        node.name,
      );
    } else if (
      (compiler.isFunctionDeclaration(node) || compiler.isClassDeclaration(node) || compiler.isEnumDeclaration(node)) &&
      node.name &&
      !compiler.isSourceFile(node.parent)
    ) {
      add(nearestBlockScope(compiler, node.parent) ?? nearestFunctionScope(compiler, node.parent), node.name);
    } else if ((compiler.isFunctionExpression(node) || compiler.isClassExpression(node)) && node.name) {
      add(node, node.name);
    } else if (compiler.isCatchClause(node)) {
      add(node, node.variableDeclaration?.name);
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  return bindings;
}

export function collectBindingNames(compiler: typeof ts, name: ts.BindingName | undefined, output: Set<string>): void {
  if (!name) return;
  if (compiler.isIdentifier(name)) {
    output.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (!compiler.isOmittedExpression(element)) collectBindingNames(compiler, element.name, output);
  }
}

export function nearestFunctionScope(compiler: typeof ts, node: ts.Node | undefined): ts.Node | undefined {
  for (let current = node; current && !compiler.isSourceFile(current); current = current.parent) {
    if (compiler.isFunctionLikeDeclaration(current)) return current;
  }
  return undefined;
}

export function nearestBlockScope(compiler: typeof ts, node: ts.Node | undefined): ts.Node | undefined {
  for (let current = node; current && !compiler.isSourceFile(current); current = current.parent) {
    if (compiler.isBlock(current) || compiler.isCatchClause(current) || compiler.isFunctionLikeDeclaration(current))
      return current;
  }
  return undefined;
}

export function locallyBoundTarget(name: string): string {
  return `local:${encodeURIComponent(name)}`;
}

export function expressionName(compiler: typeof ts, expression: ts.Expression): string | undefined {
  if (compiler.isIdentifier(expression)) return expression.text;
  if (compiler.isPropertyAccessExpression(expression)) {
    if (expression.expression.kind === compiler.SyntaxKind.ThisKeyword) return `this.${expression.name.text}`;
    if (compiler.isIdentifier(expression.expression)) return `${expression.expression.text}.${expression.name.text}`;
    return `property.${expression.name.text}`;
  }
  if (compiler.isElementAccessExpression(expression) && expression.argumentExpression) {
    return expressionName(compiler, expression.argumentExpression);
  }
  return undefined;
}

export function spanFor(sourceFile: ts.SourceFile, start: number, end: number): CodeGraphSpan {
  const from = sourceFile.getLineAndCharacterOfPosition(start);
  const to = sourceFile.getLineAndCharacterOfPosition(Math.max(start, end));
  return {column: from.character + 1, endColumn: to.character + 1, endLine: to.line + 1, line: from.line + 1};
}

export function textSpan(content: string, start: number, end: number): CodeGraphSpan {
  const before = Effect.pipe(content, EffectString.slice(0, start), EffectString.split('\n'));
  const through = Effect.pipe(content, EffectString.slice(0, end), EffectString.split('\n'));
  return {
    column: before.at(-1)!.length + 1,
    endColumn: through.at(-1)!.length + 1,
    endLine: through.length,
    line: before.length,
  };
}

export function leadingDocumentation(
  compiler: typeof ts,
  sourceFile: ts.SourceFile,
  node: ts.Node,
): string | undefined {
  const ranges = compiler.getLeadingCommentRanges(sourceFile.text, node.getFullStart()) ?? [];
  const comments = EffectArray.map(
    EffectArray.filter(
      EffectArray.map(ranges, range => Effect.pipe(sourceFile.text, EffectString.slice(range.pos, range.end))),
      value => Effect.pipe(value, EffectString.startsWith('/**')),
    ),
    value =>
      Effect.pipe(
        value,
        EffectString.replace(/^\/\*\*|\*\/$/g, ''),
        EffectString.replace(/^\s*\*\s?/gm, ''),
        EffectString.trim,
      ),
  );
  const value = comments.at(-1);
  return value ? Effect.pipe(value, EffectString.slice(0, 1_024)) : undefined;
}

export function parseLocallyBoundTarget(value: string): string | undefined {
  const match = /^local:(.+)$/.exec(value);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

export function typescriptNameKey(path: string, name: string): string {
  return `typescript:path:${encodeURIComponent(path)}:name:${encodeURIComponent(name)}`;
}

/** A key that only direct members of a class declaration carry, so `this.name` never matches nested or merged names. */
export function typescriptMemberKey(
  path: string,
  side: TypeScriptMemberSide,
  qualifiedName: string,
  discriminator?: 'implementation',
): string {
  const key = `typescript:path:${encodeURIComponent(path)}:member:${side}:${encodeURIComponent(qualifiedName)}`;
  return discriminator === undefined ? key : `${key}:${discriminator}`;
}

export function typescriptQualifiedKey(path: string, qualifiedName: string): string {
  return `typescript:path:${encodeURIComponent(path)}:qualified:${encodeURIComponent(qualifiedName)}`;
}

export function typescriptCallableKey(
  path: string,
  value: string,
  scope: 'name' | 'qualified',
  discriminator: `arity:${number}` | 'implementation',
): string {
  return `${scope === 'name' ? typescriptNameKey(path, value) : typescriptQualifiedKey(path, value)}:${discriminator}`;
}

export function typescriptMergeCanonicalKey(path: string, value: string, scope: 'name' | 'qualified'): string {
  return `${scope === 'name' ? typescriptNameKey(path, value) : typescriptQualifiedKey(path, value)}:merge-canonical`;
}

export function importBindingTarget(specifier: string, imported: string, local: string): string {
  return `import:${encodeURIComponent(specifier)}:${encodeURIComponent(imported)}:${encodeURIComponent(local)}`;
}

export function parseImportBindingTarget(
  value: string,
): {readonly imported: string; readonly local: string; readonly specifier: string} | undefined {
  const match = /^import:([^:]*):([^:]*):([^:]*)$/.exec(value);
  if (!match) return undefined;
  try {
    return {
      imported: decodeURIComponent(match[2]),
      local: decodeURIComponent(match[3]),
      specifier: decodeURIComponent(match[1]),
    };
  } catch {
    return undefined;
  }
}

export function groupSymbols(
  symbols: readonly CodeGraphSymbol[],
  key: (symbol: CodeGraphSymbol) => string,
): ReadonlyMap<string, readonly CodeGraphSymbol[]> {
  const result = new Map<string, CodeGraphSymbol[]>();
  for (const symbol of symbols) {
    const value = key(symbol);
    const existing = result.get(value);
    if (existing) existing.push(symbol);
    else result.set(value, [symbol]);
  }
  return result;
}

export function uniqueSymbol(symbols: readonly CodeGraphSymbol[] | undefined): CodeGraphSymbol | undefined {
  return symbols?.length === 1 ? symbols[0] : undefined;
}

function boundedTypeScriptSignature(text: string, start: number, end: number): string | undefined {
  return Effect.pipe(
    Effect.pipe(text, EffectString.slice(start, Math.min(end, start + 300)), EffectString.trimStart)
      // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native split limit truncates results; Effect String split has no limit parameter.
      .split(/[{\n]/, 1)[0],
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
  );
}

/** Start of the declaration header after leading decorators and their comments; undefined without decorators. */
function typeScriptDeclarationHeaderStart(
  compiler: typeof ts,
  sourceFile: ts.SourceFile,
  node: ts.Node,
): number | undefined {
  if (!('modifiers' in node) || !EffectArray.isArray(node.modifiers)) return undefined;
  let decoratorEnd: number | undefined;
  for (const modifier of node.modifiers) {
    if (
      !Predicate.isObject(modifier) ||
      modifier.kind !== compiler.SyntaxKind.Decorator ||
      !('end' in modifier) ||
      typeof modifier.end !== 'number'
    )
      break;
    decoratorEnd = modifier.end;
  }
  if (decoratorEnd === undefined) return undefined;
  // Trailing ranges hold same-line comments; leading ranges hold comments on later lines.
  const comments = [
    ...(compiler.getTrailingCommentRanges(sourceFile.text, decoratorEnd) ?? []),
    ...(compiler.getLeadingCommentRanges(sourceFile.text, decoratorEnd) ?? []),
  ];
  return Math.max(decoratorEnd, ...EffectArray.map(comments, comment => comment.end));
}

/** The display signature starts after leading decorators; the identity signature keeps the raw declaration text. */
export function typeScriptSignatures(
  compiler: typeof ts,
  sourceFile: ts.SourceFile,
  node: ts.Node,
): {readonly display: string | undefined; readonly identity: string | undefined} {
  const start = node.getStart(sourceFile, false);
  const identity = boundedTypeScriptSignature(sourceFile.text, start, node.getEnd());
  const headerStart = typeScriptDeclarationHeaderStart(compiler, sourceFile, node);
  return {
    display:
      headerStart === undefined ? identity : boundedTypeScriptSignature(sourceFile.text, headerStart, node.getEnd()),
    identity,
  };
}
