export interface ParentMonitorOptions {
  parentPid: number;
  onParentGone: () => void | Promise<void>;
  intervalMs?: number;
  isProcessAlive?: (pid: number) => boolean;
  schedule?: (callback: () => void, intervalMs: number) => NodeJS.Timeout;
  cancel?: (timer: NodeJS.Timeout) => void;
}

export interface ParentMonitor {
  stop(): void;
}

export function createParentMonitor(options: ParentMonitorOptions): ParentMonitor {
  const isProcessAlive = options.isProcessAlive ?? processExists;
  const schedule =
    options.schedule ?? ((callback, intervalMs) => setInterval(callback, intervalMs));
  const cancel = options.cancel ?? ((timer) => clearInterval(timer));
  let stopped = false;
  let triggered = false;

  const timer = schedule(() => {
    if (stopped || triggered || isProcessAlive(options.parentPid)) return;
    triggered = true;
    cancel(timer);
    void Promise.resolve(options.onParentGone()).catch(() => undefined);
  }, options.intervalMs ?? 500);
  timer.unref?.();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      cancel(timer);
    },
  };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM"
    );
  }
}
