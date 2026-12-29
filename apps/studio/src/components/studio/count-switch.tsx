"use client";

import { useEffect, useState } from "react";
import type { CountState } from "@/lib/count";

const WHAT = "Once a day AETHER sends a random number so its maker can count users. Nothing else.";

async function ask(on?: boolean): Promise<CountState | null> {
  try {
    const response = await fetch(
      "/api/count",
      on === undefined
        ? undefined
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }) },
    );
    return response.ok ? ((await response.json()) as CountState) : null;
  } catch {
    return null;
  }
}

/**
 * The first-run notice and the off switch, in one place. Shows nothing unless
 * this is the installed app.
 */
export function CountSwitch() {
  const [state, setState] = useState<CountState | null>(null);
  useEffect(() => {
    void ask().then(setState);
  }, []);
  if (!state?.active) return null;

  const choose = (on: boolean) => void ask(on).then((next) => next && setState(next));
  const button =
    "min-h-6 rounded border border-zinc-700 px-2 font-mono text-[11px] text-zinc-200 hover:bg-zinc-800";

  if (!state.seen) {
    return (
      <div
        role="region"
        aria-label="Counting users"
        className="fixed inset-x-3 bottom-3 z-40 flex flex-wrap items-center gap-2 rounded border border-zinc-700 bg-surface-1 px-3 py-2 text-xs text-zinc-200"
      >
        <span className="mr-auto">{WHAT}</span>
        <button type="button" className={button} onClick={() => choose(true)}>
          OK
        </button>
        <button type="button" className={button} onClick={() => choose(false)}>
          Turn it off
        </button>
      </div>
    );
  }
  return (
    <button
      type="button"
      title={`${WHAT} Press to turn it ${state.on ? "off" : "on"}.`}
      aria-pressed={state.on}
      className="min-h-6 font-mono text-[11px] tracking-tight text-zinc-500 hover:text-zinc-200"
      onClick={() => choose(!state.on)}
    >
      COUNT ME: {state.on ? "ON" : "OFF"}
    </button>
  );
}
