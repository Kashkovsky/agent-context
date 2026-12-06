import {Array as EffectArray} from 'effect';
import type {Node} from 'web-tree-sitter';
import type {TreeSitterNavigationFactInput} from '../../tree_sitter/extractor.js';
import type {CodeGraphNavigationFacts} from '../../types.js';
import {collectQualifiedWriteFacts, onlyQualifierUses, reassigns, sameNode} from '../qualified_write_facts.js';

/**
 * Rust: `fs::write(<parameter>, ...)` or `fs::write(...)?` as a statement in the single `if <parameter> {` branch
 * of a top-level function, after one `use std::fs;`. `fs` must not be bound otherwise.
 */
export function collectRustNavigationFacts(input: TreeSitterNavigationFactInput): CodeGraphNavigationFacts | undefined {
  return collectQualifiedWriteFacts(
    {
      module: 'std::fs',
      imported: 'write',
      local: 'fs::write',
      ownerKind: 'function',
      importOf,
      writeCall,
      guard,
    },
    input,
  );
}

function importOf(root: Node): Node | undefined {
  const uses = EffectArray.filter(
    root.namedChildren,
    node => node?.type === 'use_declaration' && node.childForFieldName('argument')?.text === 'std::fs',
  );
  const use = uses[0];
  if (uses.length !== 1 || !use) return undefined;
  // `fs` may only be the last segment of that use path or the path of a scoped call.
  const qualified = onlyQualifierUses(root, 'fs', identifier => {
    const parent = identifier.parent;
    return (
      parent?.type === 'scoped_identifier' &&
      (sameNode(parent.childForFieldName('path'), identifier) ||
        (sameNode(parent.childForFieldName('name'), identifier) && sameNode(parent.parent, use)))
    );
  });
  return qualified ? use : undefined;
}

function writeCall(node: Node) {
  if (node.type !== 'call_expression') return undefined;
  const callee = node.childForFieldName('function');
  if (
    callee?.type !== 'scoped_identifier' ||
    callee.childForFieldName('path')?.text !== 'fs' ||
    callee.childForFieldName('name')?.text !== 'write'
  )
    return undefined;
  const args = node.childForFieldName('arguments')?.namedChildren ?? [];
  const target = args[0];
  if (args.length !== 2 || target?.type !== 'identifier' || !EffectArray.every(args, arg => !!arg && simpleValue(arg)))
    return undefined;
  return {call: node, evidence: callee, target};
}

function guard(call: Node) {
  const inner = call.parent?.type === 'try_expression' ? call.parent : call;
  const statement = inner.parent;
  const block = statement?.parent;
  const expression = block?.parent;
  if (statement?.type !== 'expression_statement' || block?.type !== 'block' || expression?.type !== 'if_expression')
    return undefined;
  if (!EffectArray.every(block.namedChildren, item => !!item && (sameNode(item, statement) || letDeclaration(item))))
    return undefined;
  const alternative = expression.childForFieldName('alternative');
  const branch = sameNode(expression.childForFieldName('consequence'), block)
    ? ('then' as const)
    : sameNode(alternative?.namedChildren[0], block)
      ? ('else' as const)
      : undefined;
  const condition = expression.childForFieldName('condition');
  const guardStatement = expression.parent;
  const body = guardStatement?.parent;
  const owner = body?.parent;
  if (
    !branch ||
    condition?.type !== 'identifier' ||
    guardStatement?.type !== 'expression_statement' ||
    body?.type !== 'block' ||
    owner?.type !== 'function_item' ||
    owner.parent?.type !== 'source_file' ||
    !parameterNames(owner).includes(condition.text) ||
    reassigns(body, condition.text, ['assignment_expression']) ||
    !ownerBody(body, guardStatement)
  )
    return undefined;
  const name = owner.childForFieldName('name')?.text;
  return name ? {owner, name, condition, branch} : undefined;
}

/** Owner body: `let` declarations, the guard, then a final simple value, `Ok(<simple>)` or simple `return`. */
function ownerBody(body: Node, guarded: Node): boolean {
  const statements = body.namedChildren;
  let seenGuard = false;
  for (const [index, statement] of statements.entries()) {
    if (!statement) return false;
    if (!seenGuard && letDeclaration(statement)) continue;
    if (!seenGuard && sameNode(statement, guarded)) {
      seenGuard = true;
      continue;
    }
    if (seenGuard && index === statements.length - 1 && tail(statement)) continue;
    return false;
  }
  return seenGuard;
}

function tail(node: Node): boolean {
  if (node.type === 'expression_statement') {
    const returned = node.namedChildren[0];
    return returned?.type === 'return_expression' && (!returned.namedChildren[0] || tail(returned.namedChildren[0]));
  }
  return simpleValue(node) || plainCall(node);
}

/** `let <name> = <simple>;` or `let <name> = <function>(<simple>, ...);`. */
function letDeclaration(statement: Node): boolean {
  const value = statement.childForFieldName('value');
  return (
    statement.type === 'let_declaration' &&
    statement.childForFieldName('pattern')?.type === 'identifier' &&
    !!value &&
    (simpleValue(value) || plainCall(value))
  );
}

function plainCall(node: Node): boolean {
  return (
    node.type === 'call_expression' &&
    node.childForFieldName('function')?.type === 'identifier' &&
    EffectArray.every(node.childForFieldName('arguments')?.namedChildren ?? [], arg => !!arg && simpleValue(arg))
  );
}

/** Identifiers, literals and a shared reference to an identifier, such as `&text`. */
function simpleValue(node: Node): boolean {
  if (node.type === 'reference_expression') {
    const value = node.childForFieldName('value');
    return (
      value?.type === 'identifier' && !EffectArray.some(node.children, child => child?.type === 'mutable_specifier')
    );
  }
  return ['identifier', 'integer_literal', 'float_literal', 'string_literal', 'boolean_literal'].includes(node.type);
}

function parameterNames(fn: Node): readonly string[] {
  return EffectArray.flatMap(fn.childForFieldName('parameters')?.namedChildren ?? [], parameter => {
    const pattern = parameter?.type === 'parameter' ? parameter.childForFieldName('pattern') : undefined;
    return pattern?.type === 'identifier' ? [pattern.text] : [];
  });
}
