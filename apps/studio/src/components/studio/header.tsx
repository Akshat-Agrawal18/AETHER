"use client";

import type { HealthState } from "@/lib/store";
import { CountSwitch } from "@/components/studio/count-switch";
import { Switch } from "@/components/ui/switch";
import { useStudio } from "@/lib/store";
import { cn } from "@/lib/utils";

/**
 * The runtime health indicator, separated so its presentation is testable
 * (and so the header layout reads as composition). States in WORDS when
 * something is wrong: a 1.5px status dot alone cannot tell an operator WHAT
 * is wrong — the `error` state says "unhealthy" and carries the actual
 * server message (from refreshHealth) in the title/aria-label. Healthy and
 * loading stay silent: zero clutter when nothing needs attention.
 */
export function HealthStatus({ health, healthError }: { health: HealthState; healthError: string | null }) {
  const title =
    health === "error"
      ? healthError ?? "runtime unreachable"
      : health === "loading"
        ? "runtime health: loading"
        : "runtime health: ok";
  const ariaLabel =
    health === "error" ? `runtime health: error — ${healthError ?? "runtime unreachable"}` : title;
  return (
    <>
      {health === "error" ? (
        <span className="font-mono text-[10px] tracking-tight text-rose-400">unhealthy</span>
      ) : null}
      <span
        title={title}
        aria-label={ariaLabel}
        className={cn(
          "h-1.5 w-1.5 shrink-0 rounded-[2px]",
          health === "ok" && "bg-emerald-500",
          health === "error" && "bg-rose-500",
          health === "loading" && "bg-zinc-500",
        )}
      />
    </>
  );
}

export function Header() {
  const health = useStudio((state) => state.health);
  const healthError = useStudio((state) => state.healthError);
  const drawerOpen = useStudio((state) => state.drawerOpen);
  const toggleDrawer = useStudio((state) => state.toggleDrawer);

  return (
    <header className="sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between border-b border-zinc-800 bg-surface-1 px-3">
      <div className="flex select-none items-baseline gap-2">
        <span className="text-sm font-semibold tracking-tight text-zinc-50">AETHER</span>
        <span className="font-mono text-xs text-zinc-500 tabular-nums">{"// RUNTIME v0.1"}</span>
      </div>
      <div className="flex items-center gap-3">
        <span className="hidden rounded border border-zinc-800 px-1 py-px font-mono text-[10px] text-zinc-600 sm:inline">
          CMD+K
        </span>
        <span className="hidden rounded border border-zinc-800 px-1 py-px font-mono text-[10px] text-zinc-600 sm:inline">
          CMD+\
        </span>
        <label className="flex cursor-pointer items-center gap-2 select-none">
          <span className="font-mono text-[11px] tracking-tight text-zinc-400">DEV PROVENANCE</span>
          <Switch
            checked={drawerOpen}
            onCheckedChange={toggleDrawer}
            aria-label="Toggle developer provenance drawer"
            className="data-[state=checked]:bg-sky-400 data-[state=unchecked]:bg-zinc-800"
          />
        </label>
        <CountSwitch />
        <HealthStatus health={health} healthError={healthError} />
      </div>
    </header>
  );
}
