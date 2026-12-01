import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  isLoginShellEnvRefreshEnabled,
  refreshLoginShellEnv,
  disposeShellEnvironment,
  warmShellEnvironment,
} from './system-paths.js';

// Owns the lifecycle of the cached login-shell environment.
//
// - `startWarmup()` overlaps the global capture with module initialization.
//   The bootstrap hook keeps the bounded readiness wait, and cold launchers
//   still use their own deadlines if warming continues.
// - `refresh()`: throttled, fire-and-forget. Called from a global HTTP
//   middleware so the user can edit dotfiles, reconnect, and have elevenex
//   pick up the changes without a backend restart.
@Injectable()
export class ShellEnvService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ShellEnvService.name);
  private startupCapture?: {
    readonly startedAt: number;
    readonly pending: Promise<void>;
  };

  startWarmup(): void {
    if (this.startupCapture || !isLoginShellEnvRefreshEnabled()) return;

    const startedAt = Date.now();
    const pending = refreshLoginShellEnv(true);
    // The bootstrap hook observes this outcome after module initialization.
    void pending.catch(() => undefined);
    this.startupCapture = { startedAt, pending };
  }

  async onApplicationBootstrap(): Promise<void> {
    this.startWarmup();
    const capture = this.startupCapture;
    if (!capture) return;

    const settled = await warmShellEnvironment(capture.pending);
    this.logger.log(
      settled
        ? `Login-shell env capture settled in ${Date.now() - capture.startedAt}ms`
        : 'Login-shell env warm-up continues in the background',
    );
  }

  refresh(): void {
    if (!isLoginShellEnvRefreshEnabled()) return;

    void refreshLoginShellEnv();
  }

  onModuleDestroy(): void {
    disposeShellEnvironment();
  }
}
