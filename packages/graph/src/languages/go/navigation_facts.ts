import {Array as EffectArray} from 'effect';
import type {Node} from 'web-tree-sitter';
import type {TreeSitterNavigationFactInput} from '../../tree_sitter/extractor.js';
import type {CodeGraphNavigationFacts} from '../../types.js';
import {collectQualifiedWriteFacts, onlyQualifierUses, reassigns, sameNode} from '../qualified_write_facts.js';

/**
 * Go: `os.WriteFile(<parameter>, ...)` in the single `if <parameter> {` branch of a top-level function, as a plain
 * statement or as the initializer of an `if err := ...; err != nil { return ... }` check. The `os` import must be
 * unaliased and `os` never bound locally.
 */
export function collectGoNavigationFacts(input: TreeSitterNavigationFactInput): CodeGraphNavigationFacts | undefined {
  return collectQualifiedWriteFacts(
    {
      module: 'os',
      imported: 'WriteFile',
      local: 'os.WriteFile',
      ownerKind: 'function',
      importOf,
      writeCall,
      guard,
    },
    input,
  );
}

function importOf(root: Node): Node | undefined {
  const specs: Node[] = [];
  const stack: Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'import_spec' && node.childForFieldName('path')?.text === '"os"') specs.push(node);
    for (const child of node.namedChildren) if (child) stack.push(child);
  }
  const spec = specs[0];
  if (specs.length !== 1 || !spec || spec.childForFieldName('name')) return undefined;
  // `os` may only be the operand of a selector; a parameter or variable named os shadows the package.
  const qualified = onlyQualifierUses(
    root,
    'os',
    identifier =>
      identifier.parent?.type === 'selector_expression' &&
      sameNode(identifier.parent.childForFieldName('operand'), identifier),
  );
  return qualified ? spec : undefined;
}

function writeCall(node: Node) {
  if (node.type !== 'call_expression') return undefined;
  const callee = node.childForFieldName('function');
  if (
    callee?.type !== 'selector_expression' ||
    callee.childForFieldName('operand')?.text !== 'os' ||
    callee.childForFieldName('field')?.text !== 'WriteFile'
  )
    return undefined;
  const args = node.childForFieldName('arguments')?.namedChildren ?? [];
  const target = args[0];
  if (args.length !== 3 || target?.type !== 'identifier' || !EffectArray.every(args, arg => !!arg && simpleValue(arg)))
    return undefined;
  return {call: node, evidence: callee, target};
}

function guard(call: Node) {
  const statement = writeStatement(call);
  const list = statement?.parent;
  const block = list?.type === 'statement_list' ? list.parent : undefined;
  const branchOwner = block?.parent;
  if (!statement || block?.type !== 'block' || branchOwner?.type !== 'if_statement') return undefined;
  if (!EffectArray.every(list?.namedChildren ?? [], item => !!item && (sameNode(item, statement) || declaration(item))))
    return undefined;
  const branch = sameNode(branchOwner.childForFieldName('consequence'), block)
    ? ('then' as const)
    : sameNode(branchOwner.childForFieldName('alternative'), block)
      ? ('else' as const)
      : undefined;
  const condition = branchOwner.childForFieldName('condition');
  const ownerList = branchOwner.parent;
  const owner = ownerList?.type === 'statement_list' ? ownerList.parent?.parent : undefined;
  if (
    !branch ||
    branchOwner.childForFieldName('initializer') ||
    condition?.type !== 'identifier' ||
    owner?.type !== 'function_declaration' ||
    owner.parent?.type !== 'source_file' ||
    !parameterNames(owner).includes(condition.text) ||
    reassigns(owner.childForFieldName('body'), condition.text, ['assignment_statement']) ||
    !ownerList ||
    !ownerBody(ownerList, branchOwner)
  )
    return undefined;
  const name = owner.childForFieldName('name')?.text;
  return name ? {owner, name, condition, branch} : undefined;
}

/** The statement holding the call: a plain call statement or an error-check `if` whose initializer is the call. */
function writeStatement(call: Node): Node | undefined {
  const parent = call.parent;
  if (parent?.type === 'expression_statement') return parent;
  const list = parent?.type === 'expression_list' ? parent : undefined;
  const assignment = list?.parent;
  const check = assignment?.parent;
  if (
    list?.namedChildren.length !== 1 ||
    assignment?.type !== 'short_var_declaration' ||
    check?.type !== 'if_statement' ||
    !sameNode(check.childForFieldName('initializer'), assignment) ||
    check.childForFieldName('alternative')
  )
    return undefined;
  const error = assignment.childForFieldName('left')?.namedChildren;
  const condition = check.childForFieldName('condition');
  const body = check.childForFieldName('consequence')?.namedChildren[0]?.namedChildren ?? [];
  return error?.length === 1 &&
    error[0]?.type === 'identifier' &&
    condition?.type === 'binary_expression' &&
    condition.childForFieldName('left')?.text === error[0].text &&
    condition.childForFieldName('right')?.type === 'nil' &&
    EffectArray.every(body, item => item?.type === 'return_statement' && simpleReturn(item))
    ? check
    : undefined;
}

/** Owner body: declarations, the guard, then a final return of simple values. */
function ownerBody(list: Node, guarded: Node): boolean {
  const statements = list.namedChildren;
  let seenGuard = false;
  for (const [index, statement] of statements.entries()) {
    if (!statement) return false;
    if (!seenGuard && declaration(statement)) continue;
    if (!seenGuard && sameNode(statement, guarded)) {
      seenGuard = true;
      continue;
    }
    if (
      seenGuard &&
      index === statements.length - 1 &&
      statement.type === 'return_statement' &&
      simpleReturn(statement)
    )
      continue;
    return false;
  }
  return seenGuard;
}

/** `<name> := <simple>` or `<name> := <function>(<simple>, ...)`. */
function declaration(statement: Node): boolean {
  if (statement.type !== 'short_var_declaration') return false;
  const left = statement.childForFieldName('left')?.namedChildren ?? [];
  const right = statement.childForFieldName('right')?.namedChildren ?? [];
  const value = right[0];
  if (left.length !== 1 || left[0]?.type !== 'identifier' || right.length !== 1 || !value) return false;
  if (simpleValue(value)) return true;
  const callee = value.type === 'call_expression' ? value.childForFieldName('function') : undefined;
  return (
    callee?.type === 'identifier' &&
    EffectArray.every(value.childForFieldName('arguments')?.namedChildren ?? [], arg => !!arg && simpleValue(arg))
  );
}

function simpleReturn(statement: Node): boolean {
  return EffectArray.every(
    statement.namedChildren[0]?.namedChildren ?? [],
    value => !!value && (simpleValue(value) || value.type === 'nil'),
  );
}

/** Identifiers, literals and a type conversion of a simple value, such as `[]byte(text)`. */
function simpleValue(node: Node): boolean {
  if (node.type === 'type_conversion_expression') {
    const operand = node.childForFieldName('operand');
    return !!operand && simpleValue(operand);
  }
  return [
    'identifier',
    'int_literal',
    'float_literal',
    'interpreted_string_literal',
    'raw_string_literal',
    'true',
    'false',
    'nil',
  ].includes(node.type);
}

function parameterNames(fn: Node): readonly string[] {
  return EffectArray.flatMap(fn.childForFieldName('parameters')?.namedChildren ?? [], parameter =>
    parameter?.type === 'parameter_declaration'
      ? EffectArray.flatMap(parameter.childrenForFieldName('name'), name =>
          name?.type === 'identifier' ? [name.text] : [],
        )
      : [],
  );
}
