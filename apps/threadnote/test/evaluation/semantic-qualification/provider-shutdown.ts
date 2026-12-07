import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {lstat, readFile, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Array as EffectArray, Schema, String as EffectString} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import {
  runtimeAssertPrivateWriterDirectoryCurrent,
  runtimeClosePrivateWriterDirectory,
  runtimeOpenPrivateWriterDirectory,
  runtimeReadPrivateWriterFile,
  runtimeRemovePrivateWriterFile,
  type RuntimePrivateWriterDirectory,
} from '@threadnote/platform/system';
import {Counter} from '@threadnote/semantic/contracts';

const instance = Schema.Struct({
  pid: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  identity: Schema.String,
});
const ledger = Schema.Struct({
  version: Schema.Literal(1),
  nextGeneration: Schema.optionalKey(Counter),
  slots: Schema.Array(
    Schema.Struct({owner: instance, provider: Schema.NullOr(instance), quarantined: Schema.Boolean}),
  ).check(Schema.isMaxLength(8)),
  tickets: Schema.Array(Schema.Struct({owner: instance})).check(Schema.isMaxLength(32)),
});
const bootstrapIdentity = Schema.Struct({
  dataHome: Schema.String,
  worktree: Schema.String,
  runtimeIdentity: Schema.String,
});
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const endpointName = (home: string, worktree: string, runtimeIdentity: string) =>
  EffectString.slice(0, 20)(sha256(JSON.stringify([home, worktree, runtimeIdentity])));
const fixtureEndpoints = async (home: string) =>
  EffectArray.filter(await readdir(join(home, 'semantic'), {withFileTypes: true}), entry =>
    /^[a-f0-9]{20}$/u.test(entry.name),
  );
const missing = (error: unknown) => isJsonObject(error) && error.code === 'ENOENT';
const statIfPresent = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
};
type PrivateDirectories = Map<string, RuntimePrivateWriterDirectory>;
const retainDirectory = (directories: PrivateDirectories, path: string) => {
  const current = directories.get(path);
  if (current) return current;
  const directory = runtimeOpenPrivateWriterDirectory(path);
  directories.set(path, directory);
  return directory;
};
const readAdmission = async (home: string, directories: PrivateDirectories | undefined) => {
  const maximumBytes = 128 * 1024;
  try {
    const path = join(home, 'semantic', 'admission-v1');
    const name = 'admission-v1.json';
    if (directories) {
      if (!directories.has(path) && !(await statIfPresent(path))) return undefined;
      const entry = runtimeReadPrivateWriterFile(retainDirectory(directories, path), name, maximumBytes);
      if (!entry) return undefined;
      return Schema.decodeUnknownSync(ledger)(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(entry.bytes)));
    }
    const file = join(path, name);
    const info = await lstat(file);
    if (info.size > maximumBytes || !info.isFile() || info.isSymbolicLink())
      throw new Error('Unknown fixture admission');
    const bytes = await readFile(file);
    if (bytes.length > maximumBytes) throw new Error('Unknown fixture admission');
    return Schema.decodeUnknownSync(ledger)(JSON.parse(bytes.toString('utf8')));
  } catch (error) {
    if (!directories && missing(error)) return undefined;
    // The candidate report projects only this static message; private ledger details stay in the in-memory cause.
    throw new Error('Unknown fixture admission', {cause: error});
  }
};
const absent = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isJsonObject(error) && error.code === 'ESRCH';
  }
};
const groupAbsent = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return isJsonObject(error) && error.code === 'ESRCH';
  }
};

type FixtureProviderWitness = {
  readonly endpoint: string;
  readonly bootstrapDigest: string;
  readonly admission: typeof ledger.Type;
};

export function selectFixtureProviderWitness(
  beforeApply: FixtureProviderWitness | undefined,
  late: typeof ledger.Type | undefined,
  endpoint: string | undefined,
) {
  return beforeApply &&
    beforeApply.endpoint === endpoint &&
    late &&
    late.nextGeneration === beforeApply.admission.nextGeneration &&
    !late.slots.length &&
    !late.tickets.length
    ? beforeApply
    : undefined;
}

/** Apply can release the original Job before fixture shutdown observes its admission slot. */
export async function captureFixtureProviderWitness(home: string, project: string, runtimeIdentity: string) {
  if (process.platform !== 'win32') return undefined;
  const directories: PrivateDirectories = new Map();
  try {
    const admission = await readAdmission(home, directories);
    if (
      !admission ||
      !admission.nextGeneration ||
      admission.tickets.length ||
      !admission.slots.length ||
      EffectArray.some(admission.slots, slot => !slot.provider || slot.quarantined)
    )
      return undefined;
    const worktree = pathToFileURL(project).href;
    const endpoint = endpointName(home, worktree, runtimeIdentity);
    const endpoints = await fixtureEndpoints(home);
    if (endpoints.length !== 1 || endpoints[0].name !== endpoint) return undefined;
    const directory = retainDirectory(directories, join(home, 'semantic', endpoint));
    const file = runtimeReadPrivateWriterFile(directory, 'host.json', 16 * 1024);
    if (!file) return undefined;
    const bootstrap = Schema.decodeUnknownSync(bootstrapIdentity)(
      JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(file.bytes)),
    );
    if (bootstrap.dataHome !== home || bootstrap.worktree !== worktree || bootstrap.runtimeIdentity !== runtimeIdentity)
      return undefined;
    return {endpoint, bootstrapDigest: sha256(file.bytes), admission} satisfies FixtureProviderWitness;
  } catch {
    return undefined;
  } finally {
    for (const directory of directories.values()) runtimeClosePrivateWriterDirectory(directory);
  }
}

/** Deleting our exact private bootstrap is the existing worker's cooperative shutdown contract. */
export async function shutdownFixtureProviders(
  home: string,
  project: string,
  providerExpected = false,
  candidateRuntimeIdentity?: string,
  beforeApply?: FixtureProviderWitness,
) {
  const directories = process.platform === 'win32' ? new Map<string, RuntimePrivateWriterDirectory>() : undefined;
  try {
    return await observeShutdown(
      home,
      pathToFileURL(project).href,
      directories,
      providerExpected,
      candidateRuntimeIdentity,
      beforeApply,
    );
  } finally {
    for (const directory of directories?.values() ?? []) runtimeClosePrivateWriterDirectory(directory);
  }
}

async function observeShutdown(
  home: string,
  worktree: string,
  directories: PrivateDirectories | undefined,
  providerExpected: boolean,
  candidateRuntimeIdentity: string | undefined,
  beforeApply: FixtureProviderWitness | undefined,
) {
  const started = Date.now();
  const providers = new Set<number>(),
    workers = new Set<number>();
  const removed: string[] = [];
  const candidateEndpoint = candidateRuntimeIdentity && endpointName(home, worktree, candidateRuntimeIdentity);
  let observedCoordinator = false;
  const late = await readAdmission(home, directories);
  const earlier =
    directories && providerExpected ? selectFixtureProviderWitness(beforeApply, late, candidateEndpoint) : undefined;
  const initial = earlier?.admission ?? late;
  if (initial) {
    for (const slot of initial.slots) {
      workers.add(slot.owner.pid);
      if (slot.provider) providers.add(slot.provider.pid);
    }
    for (const ticket of initial.tickets) workers.add(ticket.owner.pid);
  }
  try {
    const endpoints = await fixtureEndpoints(home);
    observedCoordinator = endpoints.length > 0;
    if (directories && EffectArray.some(endpoints, entry => entry.name !== candidateEndpoint))
      throw new Error('Unexpected Windows fixture endpoint');
    for (const entry of endpoints) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Unknown fixture coordinator directory');
      const endpoint = join(home, 'semantic', entry.name);
      const directory = directories && retainDirectory(directories, endpoint);
      const file = join(endpoint, 'host.json');
      const maximumBytes = 16 * 1024;
      const entryProof = directory && runtimeReadPrivateWriterFile(directory, 'host.json', maximumBytes);
      let raw: string;
      if (directory) {
        if (!entryProof) throw new Error('Unknown fixture bootstrap');
        raw = new TextDecoder('utf-8', {fatal: true}).decode(entryProof.bytes);
      } else {
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > maximumBytes)
          throw new Error('Unknown fixture bootstrap');
        raw = await readFile(file, 'utf8');
      }
      const bootstrap = Schema.decodeUnknownSync(bootstrapIdentity)(JSON.parse(raw));
      if (
        bootstrap.dataHome !== home ||
        bootstrap.worktree !== worktree ||
        endpointName(home, worktree, bootstrap.runtimeIdentity) !== entry.name ||
        (directories && bootstrap.runtimeIdentity !== candidateRuntimeIdentity) ||
        (earlier && (!entryProof || sha256(entryProof.bytes) !== earlier.bootstrapDigest))
      )
        throw new Error('Foreign bootstrap in fixture home');
      if (directory && entryProof)
        runtimeRemovePrivateWriterFile(directory, 'host.json', entryProof.identity, () =>
          runtimeAssertPrivateWriterDirectoryCurrent(directory),
        );
      else await rm(file);
      removed.push(entry.name);
    }
  } catch (error) {
    if (observedCoordinator || !missing(error)) throw new Error('Unknown fixture coordinator proof', {cause: error});
  }
  const processWitnesses = () => {
    const owners = EffectArray.map([...workers], pid => ({pid, absent: absent(pid)}));
    const leaders = EffectArray.map([...providers], pid => ({
      pid,
      absent: absent(pid),
      ...(directories ? {} : {groupAbsent: groupAbsent(pid)}),
    }));
    const gone =
      EffectArray.every(owners, owner => owner.absent) &&
      EffectArray.every(leaders, leader => leader.absent && (directories !== undefined || leader.groupAbsent === true));
    return {owners, leaders, gone};
  };
  // A running coordinator holds its worker lock and socket in its own directory and removes both when it exits. A
  // crashed one leaves them, so their absence proves a released endpoint where no admission entry names its process.
  const endpointsReleased = async () => {
    for (const name of removed) {
      const endpoint = join(home, 'semantic', name);
      if (!directories) {
        if (EffectArray.some(['worker.lock', 'rpc.sock'], file => existsSync(join(endpoint, file)))) return false;
        continue;
      }
      try {
        const directory = retainDirectory(directories, endpoint);
        runtimeAssertPrivateWriterDirectoryCurrent(directory);
        for (const file of ['host.json', 'startup.lock', 'worker.lock', 'rpc.sock'])
          if (await statIfPresent(join(endpoint, file))) return false;
        runtimeAssertPrivateWriterDirectoryCurrent(directory);
      } catch (error) {
        throw new Error('Unknown fixture coordinator proof', {cause: error});
      }
    }
    return true;
  };
  while ((!processWitnesses().gone || !(await endpointsReleased())) && Date.now() - started < 5000)
    await new Promise(resolve => setTimeout(resolve, 25));
  const released = await endpointsReleased();
  const {owners, leaders, gone} = processWitnesses();
  const final = await readAdmission(home, directories);
  // A verifier is owned by its admission slot before a provider PID exists. Dead coordinator
  // PIDs cannot replace the native owner's missing group-drain proof or erase a retained slot.
  const unknownObserved =
    EffectArray.some(initial?.slots ?? [], slot => slot.quarantined) ||
    EffectArray.some(final?.slots ?? [], slot => slot.quarantined);
  const admissionResolved =
    !unknownObserved &&
    (initial === undefined
      ? final === undefined && removed.length === 0
      : final !== undefined && final.slots.length === 0 && final.tickets.length === 0);
  const coordinatorObserved = !observedCoordinator || workers.size > 0 || released;
  const windowsJobReleaseRequired = directories !== undefined && (providerExpected || providers.size > 0);
  // On Windows a persisted provider PID cannot prove Job drain. Only the original admission owner can clear
  // a bound slot after native drain. Require both protected ledger reads and release of the original endpoints.
  const windowsJobReleaseObserved = directories
    ? providers.size > 0 &&
      admissionResolved &&
      initial?.nextGeneration !== undefined &&
      initial.nextGeneration > 0 &&
      initial.nextGeneration === final?.nextGeneration &&
      candidateEndpoint !== undefined &&
      removed.includes(candidateEndpoint) &&
      released &&
      gone
    : undefined;
  return {
    drained:
      gone &&
      admissionResolved &&
      coordinatorObserved &&
      (!directories || released) &&
      (!windowsJobReleaseRequired || windowsJobReleaseObserved === true),
    admission: {
      initial: initial ? 'observed' : 'absent',
      final: final ? 'observed' : 'absent',
      resolved: admissionResolved,
      unknownObserved,
      retainedSlots: final?.slots.length ?? null,
      quarantinedSlots: final ? EffectArray.filter(final.slots, slot => slot.quarantined).length : null,
      preProviderSlots: final ? EffectArray.filter(final.slots, slot => slot.provider === null).length : null,
      retainedTickets: final?.tickets.length ?? null,
      ...(windowsJobReleaseObserved === undefined ? {} : {windowsJobReleaseObserved}),
    },
    coordinatorObserved,
    endpointsReleased: released,
    bootstrapFilesRemoved: removed,
    workers: owners,
    providers: leaders,
    signalledLedgerPids: false,
  };
}
