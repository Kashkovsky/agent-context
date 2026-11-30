import {observeStdioClientTransportClose} from '../../helpers/stdio-client-transport-close.js';

interface CandidateTransport {
  onclose?: (() => void) | undefined;
  readonly pid: number | null;
  start: () => Promise<void>;
  close: () => Promise<void>;
}

/** Retain the exit of this child even if a later spawn receives the same PID. */
export function observeCandidateCli(child: Pick<Bun.Subprocess, 'pid' | 'exited' | 'kill'>) {
  const exited = child.exited;
  let exitObserved = false;
  void exited.then(
    () => {
      exitObserved = true;
    },
    () => undefined,
  );
  return {
    pid: child.pid,
    exited,
    get exitObserved() {
      return exitObserved;
    },
    kill: () => child.kill('SIGKILL'),
  };
}

/** SDK initialization failure can close and clear pid before Client.connect rejects. */
export function observeCandidateTransport(transport: CandidateTransport) {
  const observation = observeStdioClientTransportClose(transport);
  let ownedPid: number | null = null;
  const capture = () => {
    const pid = transport.pid;
    if (pid !== null && ownedPid === null) ownedPid = pid;
  };
  const originalStart = transport.start.bind(transport);
  transport.start = async () => {
    const starting = originalStart();
    // The SDK spawns synchronously, before initialize and before early stderr.
    capture();
    try {
      await starting;
    } finally {
      capture();
    }
  };
  const originalClose = transport.close.bind(transport);
  let closing: Promise<void> | undefined;
  transport.close = () => {
    capture();
    if (!closing) {
      closing = originalClose();
      // SDK auto-close is fire-and-forget; retain failure for our awaited cleanup.
      void closing.catch(() => undefined);
    }
    return closing;
  };
  return {
    get pid() {
      return ownedPid;
    },
    get closeObserved() {
      return observation.closeObserved;
    },
    close: () => transport.close(),
    waitForCloseIfStarted: observation.waitForCloseIfStarted,
  };
}
