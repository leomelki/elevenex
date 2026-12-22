import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  refreshLoginShellEnv,
  disposeShellEnvironment,
  warmShellEnvironment,
} from './system-paths.js';

// Start host discovery alongside module initialization. Bootstrap and cold
// launchers have separate deadlines for the shared capture.
@Injectable()
export class ShellEnvService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ShellEnvService.name);
  private refreshTimer?: NodeJS.Timeout;
  private startupCapture?: {
    readonly startedAt: number;
    readonly pending: Promise<void>;
  };

  startWarmup(afterCapture?: () => void): void {
    if (this.startupCapture) return;

    const startedAt = Date.now();
    const capture = () =>
      refreshLoginShellEnv(true).then(() => {
        if (this.refreshTimer) afterCapture?.();
      });
    const pending = capture();
    // The bootstrap hook observes this outcome after module initialization.
    void pending.catch(() => undefined);
    this.startupCapture = { startedAt, pending };
    // Socket-only sessions may run indefinitely without HTTP activity.
    // Only refresh the host here. Worktree shells are captured on demand.
    this.refreshTimer = setInterval(() => {
      void capture().catch(() => undefined);
    }, 5 * 60_000);
    this.refreshTimer.unref();
  }

  async onApplicationBootstrap(): Promise<void> {
    this.startWarmup();
    const capture = this.startupCapture;
    if (!capture) return;

    const settled = await warmShellEnvironment(capture.pending);
    this.logger.log(
      settled
        ? `Host environment capture settled in ${Date.now() - capture.startedAt}ms`
        : 'Host environment warm-up continues in the background',
    );
  }

  onModuleDestroy(): void {
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    disposeShellEnvironment();
  }
}
