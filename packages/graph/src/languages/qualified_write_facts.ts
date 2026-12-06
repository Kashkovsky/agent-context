import {Array as EffectArray, Option} from 'effect';
import type {Node} from 'web-tree-sitter';
import {
  CODE_GRAPH_NAVIGATION_FACT_BYTES,
  CODE_GRAPH_NAVIGATION_FACT_VERSION,
  CODE_GRAPH_NAVIGATION_PROOF_LIMIT,
  qualifiedNavigationWrite,
  sameSpan,
} from '../navigation_facts.js';
import type {TreeSitterNavigationFactInput} from '../tree_sitter/extractor.js';
import type {CodeGraphNavigationFacts, CodeGraphQualifiedWriteProof} from '../types.js';

const encoder = new TextEncoder();

/** One language's finite grammar of a guarded qualified write. Every hook refuses what it does not prove. */
export interface QualifiedWriteShape {
  readonly module: CodeGraphQualifiedWriteProof['module'];
  readonly imported: CodeGraphQualifiedWriteProof['imported'];
  readonly local: string;
  readonly ownerKind: 'function' | 'method';
  /** The one import that binds the qualifier, or undefined when it is absent, aliased, repeated or shadowed. */
  readonly importOf: (root: Node) => Node | undefined;
  /** For a write call: the call, the edge evidence node (the callee) and the target argument. */
  readonly writeCall: (node: Node) => {readonly call: Node; readonly evidence: Node; readonly target: Node} | undefined;
  /** The owner and the single parameter guard of the statement that holds the call, within the owner grammar. */
  readonly guard: (
    call: Node,
  ) =>
    | {readonly owner: Node; readonly name: string; readonly condition: Node; readonly branch: 'then' | 'else'}
    | undefined;
}

/**
 * Finite proofs of a possible conditional durable write through a qualified standard-library call. A file with
 * no such call has no facts; a write the grammar does not prove gives no proof. A proof states a possible source
 * effect, never an observed write.
 */
export function collectQualifiedWriteFacts(
  shape: QualifiedWriteShape,
  input: TreeSitterNavigationFactInput,
): CodeGraphNavigationFacts | undefined {
  const calls: {readonly call: Node; readonly evidence: Node; readonly target: Node}[] = [];
  const stack: Node[] = [input.root];
  while (stack.length) {
    const node = stack.pop()!;
    const write = shape.writeCall(node);
    if (write) calls.push(write);
    for (const child of node.namedChildren) if (child) stack.push(child);
  }
  if (calls.length === 0) return undefined;
  const facts = (proofs: readonly CodeGraphQualifiedWriteProof[], omitted: boolean): CodeGraphNavigationFacts => ({
    version: CODE_GRAPH_NAVIGATION_FACT_VERSION,
    omitted,
    proofs,
  });
  const declaration = shape.importOf(input.root);
  if (!declaration || qualifiedNavigationWrite(shape.module, shape.imported, shape.local)._tag === 'None')
    return facts([], false);
  const guards = EffectArray.map(calls, write => ({write, guard: shape.guard(write.call)}));
  const perOwner = new Map<number, number>();
  for (const {guard} of guards) if (guard) perOwner.set(guard.owner.id, (perOwner.get(guard.owner.id) ?? 0) + 1);
  const proofs: CodeGraphQualifiedWriteProof[] = [];
  let omitted = false;
  let bytes = 64;
  for (const {write, guard} of guards.sort((left, right) => left.write.call.startIndex - right.write.call.startIndex)) {
    // One write per owner: a call edge id does not tell two calls of the same name in one owner apart.
    if (!guard || perOwner.get(guard.owner.id) !== 1) continue;
    const ownerSpan = input.span(guard.owner);
    const owner = Option.getOrUndefined(
      EffectArray.findFirst(
        input.symbols,
        symbol => symbol.kind === shape.ownerKind && symbol.name === guard.name && sameSpan(symbol.span, ownerSpan),
      ),
    );
    const evidenceSpan = input.span(write.evidence);
    const edge = owner
      ? Option.getOrUndefined(
          EffectArray.findFirst(
            input.edges,
            candidate =>
              candidate.relation === 'calls' &&
              candidate.provenance === 'syntactic' &&
              candidate.sourceId === owner.id &&
              candidate.targetName === shape.local &&
              sameSpan(candidate.evidenceSpan, evidenceSpan),
          ),
        )
      : undefined;
    if (!owner || !edge) continue;
    const proof: CodeGraphQualifiedWriteProof = {
      ownerId: owner.id,
      ownerSpan,
      callEdgeId: edge.id,
      module: shape.module,
      imported: shape.imported,
      local: shape.local,
      importSpan: input.span(declaration),
      callSpan: input.span(write.call),
      calleeSpan: evidenceSpan,
      targetSpan: input.span(write.target),
      guard: {span: input.span(guard.condition), branch: guard.branch},
    };
    if (proofs.length >= CODE_GRAPH_NAVIGATION_PROOF_LIMIT) {
      omitted = true;
      break;
    }
    const size = encoder.encode(JSON.stringify(proof)).byteLength + 1;
    if (bytes + size > CODE_GRAPH_NAVIGATION_FACT_BYTES) {
      omitted = true;
      break;
    }
    bytes += size;
    proofs.push(proof);
  }
  return facts(proofs, omitted);
}

export function sameNode(left: Node | null | undefined, right: Node | null | undefined): boolean {
  return !!left && !!right && left.id === right.id;
}

/** True when `name` is assigned anywhere under `node` by the given assignment node types. */
export function reassigns(node: Node | null, name: string, assignmentTypes: readonly string[]): boolean {
  if (!node) return false;
  const stack: Node[] = [node];
  while (stack.length) {
    const current = stack.pop()!;
    if (assignmentTypes.includes(current.type) && current.childForFieldName('left')?.text === name) return true;
    for (const child of current.namedChildren) if (child) stack.push(child);
  }
  return false;
}

/** Every identifier with this text sits in one of the allowed positions; anything else may shadow the qualifier. */
export function onlyQualifierUses(root: Node, name: string, allowed: (identifier: Node) => boolean): boolean {
  const stack: Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'identifier' && node.text === name && !allowed(node)) return false;
    for (const child of node.namedChildren) if (child) stack.push(child);
  }
  return true;
}
