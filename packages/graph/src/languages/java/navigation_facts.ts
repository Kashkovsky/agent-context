import {Array as EffectArray} from 'effect';
import type {Node} from 'web-tree-sitter';
import type {TreeSitterNavigationFactInput} from '../../tree_sitter/extractor.js';
import type {CodeGraphNavigationFacts} from '../../types.js';
import {collectQualifiedWriteFacts, onlyQualifierUses, reassigns, sameNode} from '../qualified_write_facts.js';

/**
 * Java: `Files.writeString(<target>, ...)` as a statement in the single `if (<parameter>) {` branch of a method of
 * a top-level class, after one `import java.nio.file.Files;`. The target is a parameter or `Path.of(<parameter>)`;
 * `Files` must not be declared otherwise.
 */
export function collectJavaNavigationFacts(input: TreeSitterNavigationFactInput): CodeGraphNavigationFacts | undefined {
  return collectQualifiedWriteFacts(
    {
      module: 'java.nio.file.Files',
      imported: 'writeString',
      local: 'Files.writeString',
      ownerKind: 'method',
      importOf,
      writeCall,
      guard,
    },
    input,
  );
}

function importOf(root: Node): Node | undefined {
  const imports = EffectArray.filter(
    root.namedChildren,
    node =>
      node?.type === 'import_declaration' &&
      node.namedChildren.length === 1 &&
      node.namedChildren[0]?.text === 'java.nio.file.Files',
  );
  const declaration = imports[0];
  if (imports.length !== 1 || !declaration || /\bstatic\b/u.test(declaration.text)) return undefined;
  // `Files` may only be that import's last segment or the object of a method invocation.
  const qualified = onlyQualifierUses(root, 'Files', identifier => {
    const parent = identifier.parent;
    return (
      (parent?.type === 'scoped_identifier' && sameNode(parent.parent, declaration)) ||
      (parent?.type === 'method_invocation' && sameNode(parent.childForFieldName('object'), identifier))
    );
  });
  return qualified ? declaration : undefined;
}

function writeCall(node: Node) {
  if (node.type !== 'method_invocation') return undefined;
  const name = node.childForFieldName('name');
  if (node.childForFieldName('object')?.text !== 'Files' || name?.text !== 'writeString') return undefined;
  const args = node.childForFieldName('arguments')?.namedChildren ?? [];
  const target = args[0];
  if (args.length !== 2 || !target || !pathValue(target) || !args[1] || !simpleValue(args[1])) return undefined;
  return {call: node, evidence: name, target};
}

function guard(call: Node) {
  const statement = call.parent;
  const block = statement?.parent;
  const branchOwner = block?.parent;
  if (statement?.type !== 'expression_statement' || block?.type !== 'block' || branchOwner?.type !== 'if_statement')
    return undefined;
  if (!EffectArray.every(block.namedChildren, item => !!item && (sameNode(item, statement) || localDeclaration(item))))
    return undefined;
  const branch = sameNode(branchOwner.childForFieldName('consequence'), block)
    ? ('then' as const)
    : sameNode(branchOwner.childForFieldName('alternative'), block)
      ? ('else' as const)
      : undefined;
  const parenthesized = branchOwner.childForFieldName('condition');
  const condition = parenthesized?.type === 'parenthesized_expression' ? parenthesized.namedChildren[0] : undefined;
  const body = branchOwner.parent;
  const owner = body?.parent;
  const type = owner?.parent?.parent;
  if (
    !branch ||
    condition?.type !== 'identifier' ||
    body?.type !== 'block' ||
    owner?.type !== 'method_declaration' ||
    owner.parent?.type !== 'class_body' ||
    type?.type !== 'class_declaration' ||
    type.parent?.type !== 'program' ||
    !parameterNames(owner).includes(condition.text) ||
    reassigns(body, condition.text, ['assignment_expression']) ||
    !ownerBody(body, branchOwner)
  )
    return undefined;
  const name = owner.childForFieldName('name')?.text;
  return name ? {owner, name, condition, branch} : undefined;
}

/** Owner body: local declarations, the guard, then a final `return` of a simple value. */
function ownerBody(body: Node, guarded: Node): boolean {
  const statements = body.namedChildren;
  let seenGuard = false;
  for (const [index, statement] of statements.entries()) {
    if (!statement) return false;
    if (!seenGuard && localDeclaration(statement)) continue;
    if (!seenGuard && sameNode(statement, guarded)) {
      seenGuard = true;
      continue;
    }
    if (
      seenGuard &&
      index === statements.length - 1 &&
      statement.type === 'return_statement' &&
      (!statement.namedChildren[0] || simpleValue(statement.namedChildren[0]))
    )
      continue;
    return false;
  }
  return seenGuard;
}

/** `<Type> <name> = <simple>;` or `<Type> <name> = <method>(<simple>, ...);` with an unqualified method. */
function localDeclaration(statement: Node): boolean {
  if (statement.type !== 'local_variable_declaration') return false;
  const declarators = statement.childrenForFieldName('declarator');
  const value = declarators[0]?.childForFieldName('value');
  return (
    declarators.length === 1 &&
    !!value &&
    (simpleValue(value) ||
      (value.type === 'method_invocation' &&
        !value.childForFieldName('object') &&
        EffectArray.every(value.childForFieldName('arguments')?.namedChildren ?? [], arg => !!arg && simpleValue(arg))))
  );
}

/** A parameter or `Path.of(<parameter>)`. */
function pathValue(node: Node): boolean {
  if (node.type === 'identifier') return true;
  const args = node.childForFieldName('arguments')?.namedChildren ?? [];
  return (
    node.type === 'method_invocation' &&
    node.childForFieldName('object')?.text === 'Path' &&
    node.childForFieldName('name')?.text === 'of' &&
    args.length === 1 &&
    args[0]?.type === 'identifier'
  );
}

function simpleValue(node: Node): boolean {
  return [
    'identifier',
    'decimal_integer_literal',
    'decimal_floating_point_literal',
    'string_literal',
    'true',
    'false',
    'null_literal',
  ].includes(node.type);
}

function parameterNames(method: Node): readonly string[] {
  return EffectArray.flatMap(method.childForFieldName('parameters')?.namedChildren ?? [], parameter => {
    const name = parameter?.type === 'formal_parameter' ? parameter.childForFieldName('name') : undefined;
    return name?.type === 'identifier' ? [name.text] : [];
  });
}
