import {Effect} from 'effect';

/**
 * Bounded record buffer for the one-pass resolution-candidate projection.
 *
 * Records are 64-bit lookup-identity fingerprints with a kind: a path ordinal
 * for a reference or `PROJECTION_SYMBOL_RECORD` for a symbol. The buffer never
 * holds more than its fixed capacity. With a spill, a full buffer is sorted
 * into one segment and appended to scratch storage, so a repository of any
 * size keeps the same in-memory payload. Sorted segments are merged into the
 * persisted index order without loading them together.
 */

/** File ordinals share the record kind; 32 bits admit every inventory the scan can page through. */
export const PROJECTION_SYMBOL_RECORD = 0xffff_ffff;
export const PROJECTION_RECORDS_PER_CHUNK = 65_536;
const REFERENCE_ENTRY_BYTES = 12;
const SYMBOL_ENTRY_BYTES = 8;
/** Entries read or emitted per merge block; one block per segment is resident during a merge. */
const MERGE_BLOCK_ENTRIES = 4_096;

export type ProjectionEntryKind = 'reference' | 'symbol';

export interface ProjectionSpillError {
  readonly _tag: 'ProjectResolutionCandidateSpillError';
  readonly cause: unknown;
}

export interface ProjectionSpill {
  readonly append: (bytes: Uint8Array) => Effect.Effect<number, ProjectionSpillError>;
  readonly read: (buffer: Uint8Array, position: number) => Effect.Effect<number, ProjectionSpillError>;
}

interface SegmentSource {
  readonly entries: number;
  readonly read: (buffer: Uint8Array, entryOffset: number) => Effect.Effect<void, ProjectionSpillError>;
}

interface SpilledSegment {
  readonly referenceEntries: number;
  readonly referenceOffset: number;
  readonly symbolEntries: number;
  readonly symbolOffset: number;
}

export interface ProjectionRecordBuffer {
  /** True when the next record needs a flush first. Never true without a spill. */
  readonly full: () => boolean;
  readonly append: (fingerprint: bigint, kind: number) => void;
  /** Sorts the buffered records into one spilled segment and empties the buffer. */
  readonly flush: Effect.Effect<void, ProjectionSpillError>;
  readonly records: () => number;
  readonly spilledRecords: () => number;
  /** Streams every record: buffered and spilled. Order is unspecified. */
  readonly forEachRecord: (
    visit: (fingerprint: bigint, kind: number) => void,
  ) => Effect.Effect<void, ProjectionSpillError>;
  /** Visits complete sorted blocks of one entry kind across every segment. */
  readonly forEachSortedBlock: <E, R>(
    kind: ProjectionEntryKind,
    visit: (block: Uint8Array) => Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, E | ProjectionSpillError, R>;
}

export function createProjectionRecordBuffer(input: {
  readonly capacity: number;
  readonly spill?: ProjectionSpill;
}): ProjectionRecordBuffer {
  const recordHashes: BigUint64Array[] = [];
  const recordKinds: Uint32Array[] = [];
  const segments: SpilledSegment[] = [];
  let records = 0;
  let spilledRecords = 0;

  const recordAt = (record: number): {readonly fingerprint: bigint; readonly kind: number} => {
    const chunk = Math.floor(record / PROJECTION_RECORDS_PER_CHUNK);
    const offset = record % PROJECTION_RECORDS_PER_CHUNK;
    return {fingerprint: recordHashes[chunk][offset], kind: recordKinds[chunk][offset]};
  };

  const sortedBuffer = (): {readonly references: Uint8Array; readonly symbols: Uint8Array} => {
    let referenceCount = 0;
    for (let record = 0; record < records; record += 1) {
      if (recordAt(record).kind !== PROJECTION_SYMBOL_RECORD) referenceCount += 1;
    }
    const symbolCount = records - referenceCount;
    const referenceHigh = new Int32Array(referenceCount);
    const referenceLow = new Uint32Array(referenceCount);
    const referenceOrdinal = new Uint32Array(referenceCount);
    const symbolHigh = new Int32Array(symbolCount);
    const symbolLow = new Uint32Array(symbolCount);
    let references = 0;
    let symbols = 0;
    for (let record = 0; record < records; record += 1) {
      const {fingerprint, kind} = recordAt(record);
      const high = Number(BigInt.asIntN(32, fingerprint >> 32n));
      const low = Number(fingerprint & 0xffff_ffffn);
      if (kind === PROJECTION_SYMBOL_RECORD) {
        symbolHigh[symbols] = high;
        symbolLow[symbols] = low;
        symbols += 1;
      } else {
        referenceHigh[references] = high;
        referenceLow[references] = low;
        referenceOrdinal[references] = kind;
        references += 1;
      }
    }
    const referenceOrder = Uint32Array.from({length: referenceCount}, (_, position) => position).sort(
      (left, right) =>
        referenceHigh[left] - referenceHigh[right] ||
        referenceLow[left] - referenceLow[right] ||
        referenceOrdinal[left] - referenceOrdinal[right],
    );
    const referenceBytes = new Uint8Array(referenceCount * REFERENCE_ENTRY_BYTES);
    const referenceView = new DataView(referenceBytes.buffer);
    for (let position = 0; position < referenceCount; position += 1) {
      const source = referenceOrder[position];
      const offset = position * REFERENCE_ENTRY_BYTES;
      referenceView.setUint32(offset, referenceLow[source], true);
      referenceView.setInt32(offset + 4, referenceHigh[source], true);
      referenceView.setUint32(offset + 8, referenceOrdinal[source], true);
    }
    const symbolOrder = Uint32Array.from({length: symbolCount}, (_, position) => position).sort(
      (left, right) => symbolHigh[left] - symbolHigh[right] || symbolLow[left] - symbolLow[right],
    );
    let distinct = 0;
    const symbolBytes = new Uint8Array(symbolCount * SYMBOL_ENTRY_BYTES);
    const symbolView = new DataView(symbolBytes.buffer);
    for (let position = 0; position < symbolCount; position += 1) {
      const source = symbolOrder[position];
      if (distinct > 0) {
        const previous = (distinct - 1) * SYMBOL_ENTRY_BYTES;
        if (
          symbolView.getInt32(previous + 4, true) === symbolHigh[source] &&
          symbolView.getUint32(previous, true) === symbolLow[source]
        ) {
          continue;
        }
      }
      const offset = distinct * SYMBOL_ENTRY_BYTES;
      symbolView.setUint32(offset, symbolLow[source], true);
      symbolView.setInt32(offset + 4, symbolHigh[source], true);
      distinct += 1;
    }
    return {references: referenceBytes, symbols: symbolBytes.subarray(0, distinct * SYMBOL_ENTRY_BYTES)};
  };

  const spilledSource = (spill: ProjectionSpill, offset: number, entries: number, width: number): SegmentSource => ({
    entries,
    read: (buffer, entryOffset) =>
      Effect.gen(function* () {
        let filled = 0;
        while (filled < buffer.length) {
          const read = yield* spill.read(buffer.subarray(filled), offset + entryOffset * width + filled);
          if (read <= 0) {
            return yield* Effect.fail({
              _tag: 'ProjectResolutionCandidateSpillError',
              cause: new Error('Resolution-candidate spill segment ended early.'),
            } satisfies ProjectionSpillError);
          }
          filled += read;
        }
      }),
  });

  const memorySource = (bytes: Uint8Array, width: number): SegmentSource => ({
    entries: bytes.length / width,
    read: (buffer, entryOffset) =>
      Effect.sync(() => {
        buffer.set(bytes.subarray(entryOffset * width, entryOffset * width + buffer.length));
      }),
  });

  return {
    full: () => input.spill !== undefined && records >= input.capacity,
    append: (fingerprint, kind) => {
      const chunk = Math.floor(records / PROJECTION_RECORDS_PER_CHUNK);
      const offset = records % PROJECTION_RECORDS_PER_CHUNK;
      if (recordHashes[chunk] === undefined) {
        recordHashes.push(new BigUint64Array(PROJECTION_RECORDS_PER_CHUNK));
        recordKinds.push(new Uint32Array(PROJECTION_RECORDS_PER_CHUNK));
      }
      recordHashes[chunk][offset] = fingerprint;
      recordKinds[chunk][offset] = kind;
      records += 1;
    },
    flush: Effect.gen(function* () {
      const spill = input.spill;
      if (spill === undefined || records === 0) return;
      const sorted = sortedBuffer();
      const referenceOffset = yield* spill.append(sorted.references);
      const symbolOffset = yield* spill.append(sorted.symbols);
      segments.push({
        referenceEntries: sorted.references.length / REFERENCE_ENTRY_BYTES,
        referenceOffset,
        symbolEntries: sorted.symbols.length / SYMBOL_ENTRY_BYTES,
        symbolOffset,
      });
      spilledRecords += records;
      records = 0;
    }),
    records: () => records,
    spilledRecords: () => spilledRecords,
    forEachRecord: visit =>
      Effect.gen(function* () {
        for (let record = 0; record < records; record += 1) {
          const value = recordAt(record);
          visit(value.fingerprint, value.kind);
        }
        if (input.spill === undefined) return;
        for (const segment of segments) {
          for (const kind of ['reference', 'symbol'] as const) {
            const width = kind === 'reference' ? REFERENCE_ENTRY_BYTES : SYMBOL_ENTRY_BYTES;
            const source = spilledSource(
              input.spill,
              kind === 'reference' ? segment.referenceOffset : segment.symbolOffset,
              kind === 'reference' ? segment.referenceEntries : segment.symbolEntries,
              width,
            );
            for (let start = 0; start < source.entries; start += MERGE_BLOCK_ENTRIES) {
              const count = Math.min(MERGE_BLOCK_ENTRIES, source.entries - start);
              const block = new Uint8Array(count * width);
              yield* source.read(block, start);
              const view = new DataView(block.buffer);
              for (let entry = 0; entry < count; entry += 1) {
                const fingerprint = view.getBigUint64(entry * width, true);
                visit(
                  fingerprint,
                  kind === 'reference' ? view.getUint32(entry * width + 8, true) : PROJECTION_SYMBOL_RECORD,
                );
              }
            }
          }
        }
      }),
    forEachSortedBlock: <E, R>(kind: ProjectionEntryKind, visit: (block: Uint8Array) => Effect.Effect<void, E, R>) =>
      Effect.gen(function* () {
        const width = kind === 'reference' ? REFERENCE_ENTRY_BYTES : SYMBOL_ENTRY_BYTES;
        const sources: SegmentSource[] = [];
        if (input.spill !== undefined) {
          for (const segment of segments) {
            sources.push(
              spilledSource(
                input.spill,
                kind === 'reference' ? segment.referenceOffset : segment.symbolOffset,
                kind === 'reference' ? segment.referenceEntries : segment.symbolEntries,
                width,
              ),
            );
          }
        }
        if (records > 0) {
          const sorted = sortedBuffer();
          sources.push(memorySource(kind === 'reference' ? sorted.references : sorted.symbols, width));
        }
        yield* mergeSortedSources(sources, width, kind === 'symbol', visit);
      }),
  };
}

interface MergeCursor {
  readonly block: Uint8Array;
  readonly view: DataView;
  readonly source: SegmentSource;
  /** Entries loaded into `block`. */
  loaded: number;
  /** Next entry within `block`. */
  position: number;
  /** Source entry offset of `block[0]`. */
  start: number;
}

/**
 * K-way merge of sorted fixed-width sources. Entries compare by signed high
 * word, unsigned low word and, for references, the ordinal. Symbol output
 * drops entries equal to the previous one because segments are sorted and
 * distinct only individually.
 */
function mergeSortedSources<E, R>(
  sources: readonly SegmentSource[],
  width: number,
  distinct: boolean,
  visit: (block: Uint8Array) => Effect.Effect<void, E, R>,
): Effect.Effect<void, E | ProjectionSpillError, R> {
  return Effect.gen(function* () {
    const cursors: MergeCursor[] = [];
    for (const source of sources) {
      if (source.entries === 0) continue;
      const block = new Uint8Array(Math.min(MERGE_BLOCK_ENTRIES, source.entries) * width);
      const loaded = block.length / width;
      yield* source.read(block, 0);
      cursors.push({block, loaded, position: 0, source, start: 0, view: new DataView(block.buffer)});
    }
    const output = new Uint8Array(MERGE_BLOCK_ENTRIES * width);
    let outputEntries = 0;
    let hasPrevious = false;
    let previousHigh = 0;
    let previousLow = 0;
    while (cursors.length > 0) {
      let best = 0;
      for (let index = 1; index < cursors.length; index += 1) {
        if (compareCursor(cursors[index], cursors[best], width) < 0) best = index;
      }
      const cursor = cursors[best];
      const offset = cursor.position * width;
      const high = cursor.view.getInt32(offset + 4, true);
      const low = cursor.view.getUint32(offset, true);
      if (!distinct || !hasPrevious || high !== previousHigh || low !== previousLow) {
        output.set(cursor.block.subarray(offset, offset + width), outputEntries * width);
        outputEntries += 1;
        hasPrevious = true;
        previousHigh = high;
        previousLow = low;
        if (outputEntries === MERGE_BLOCK_ENTRIES) {
          yield* visit(output.slice());
          outputEntries = 0;
        }
      }
      cursor.position += 1;
      if (cursor.position < cursor.loaded) continue;
      const nextStart = cursor.start + cursor.loaded;
      if (nextStart >= cursor.source.entries) {
        cursors.splice(best, 1);
        continue;
      }
      const loaded = Math.min(MERGE_BLOCK_ENTRIES, cursor.source.entries - nextStart);
      yield* cursor.source.read(cursor.block.subarray(0, loaded * width), nextStart);
      cursor.start = nextStart;
      cursor.loaded = loaded;
      cursor.position = 0;
    }
    if (outputEntries > 0) yield* visit(output.slice(0, outputEntries * width));
  });
}

function compareCursor(left: MergeCursor, right: MergeCursor, width: number): number {
  const leftOffset = left.position * width;
  const rightOffset = right.position * width;
  return (
    left.view.getInt32(leftOffset + 4, true) - right.view.getInt32(rightOffset + 4, true) ||
    left.view.getUint32(leftOffset, true) - right.view.getUint32(rightOffset, true) ||
    (width === REFERENCE_ENTRY_BYTES
      ? left.view.getUint32(leftOffset + 8, true) - right.view.getUint32(rightOffset + 8, true)
      : 0)
  );
}
