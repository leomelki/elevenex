import type { IPty } from 'node-pty';

/**
 * node-pty 1.1.0 WindowsPtyAgent._cleanUpProcess drains and destroys the output
 * socket after natural exit, leaving the input pipe and its ConoutConnection worker
 * referenced. Public kill() also signals OS processes; it is unsafe after exit.
 * Only release the two instance-owned resources of the known system-ConPTY adapter.
 * Recheck this workaround with the natural-exit regression when upgrading node-pty.
 */
export function disposeExitedConpty(pty: IPty): void {
  if (process.platform !== 'win32' || !('_agent' in pty)) return;
  const agent = pty._agent;
  if (!agent || typeof agent !== 'object' || !('_useConpty' in agent) || !agent._useConpty ||
      '_useConptyDll' in agent && agent._useConptyDll) return;
  const socket = 'inSocket' in agent ? agent.inSocket : null;
  const worker = '_conoutSocketWorker' in agent ? agent._conoutSocketWorker : null;
  if (socket && typeof socket === 'object' && 'destroy' in socket && typeof socket.destroy === 'function')
    socket.destroy();
  if (worker && typeof worker === 'object' && 'dispose' in worker && typeof worker.dispose === 'function')
    worker.dispose();
}

