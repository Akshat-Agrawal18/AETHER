/**
 * AETHER CLI — runtime lifecycle helper.
 *
 * Every command boots a fresh runtime for its workspace and always releases
 * it (plugin watchers, event subscribers) in `finally`, so no CLI invocation
 * can leak a filesystem watcher or keep the process alive.
 */

import { bootstrapRuntime, type AetherRuntime } from "@aether/runtime";

export async function withRuntime<T>(
  workspace: string,
  options: { disableWorldSim?: boolean } | undefined,
  fn: (runtime: AetherRuntime) => Promise<T>,
): Promise<T> {
  const runtime = await bootstrapRuntime(workspace, options);
  try {
    return await fn(runtime);
  } finally {
    runtime.shutdown();
  }
}
