"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useStudio } from "@/lib/store";
import { cn } from "@/lib/utils";

export interface CommandAction {
  id: string;
  label: string;
  hint: string;
  run: () => void;
}

/**
 * CMD+K command bar: centered overlay, substring filter over label + hint,
 * arrow-key + enter navigation, esc to close. Solid surfaces only — no
 * backdrop blur. The dialog itself is a PROPS-DRIVEN component (actions +
 * close callback) so its presentation (focus rings, labels, listbox roles)
 * is statically testable; the store-wired `CommandBar` wrapper below mounts
 * it fresh (remount => fresh local state) on every open.
 */
export function CommandBarDialog({ actions, close }: { actions: CommandAction[]; close: () => void }) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return actions;
    return actions.filter(
      (action) =>
        action.label.toLowerCase().includes(needle) || action.hint.toLowerCase().includes(needle),
    );
  }, [actions, query]);

  // Derived clamp: filtering may shrink the list under the active cursor.
  const clampedIndex = Math.min(activeIndex, Math.max(0, filtered.length - 1));

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const active = list.children[clampedIndex] as HTMLElement | undefined;
    active?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(index + 1, filtered.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const action = filtered[clampedIndex];
      if (action) action.run();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60"
      onClick={() => close()}
      role="presentation"
    >
      <div
        className="absolute left-1/2 top-1/4 w-[420px] max-w-[90vw] -translate-x-1/2 rounded border border-zinc-800 bg-surface-2"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Command bar"
      >
        <input
          autoFocus
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={onKeyDown}
          placeholder="Type a command…"
          spellCheck={false}
          aria-label="Command filter"
          className="w-full bg-transparent px-3 py-2.5 font-sans text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-sky-400"
        />
        <div ref={listRef} className="max-h-64 overflow-y-auto border-t border-zinc-800" role="listbox">
          {filtered.length === 0 ? (
            <div className="px-3 py-2 text-xs text-zinc-600">No matching command</div>
          ) : (
            filtered.map((action, index) => (
              <button
                key={action.id}
                type="button"
                role="option"
                aria-selected={index === clampedIndex}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={action.run}
                className={cn(
                  "flex h-8 w-full items-center justify-between gap-2 px-3 text-left text-xs text-zinc-300",
                  "transition-[background-color] duration-[120ms] ease-out",
                  "focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-400",
                  index === clampedIndex && "bg-zinc-800/60",
                )}
              >
                <span>{action.label}</span>
                <span className="font-mono text-[10px] text-zinc-600">{action.hint}</span>
              </button>
            ))
          )}
        </div>
        <div className="flex items-center justify-between border-t border-zinc-800/60 px-3 py-1.5">
          <span className="font-mono text-[10px] text-zinc-700">↑↓ navigate · ↩ run · esc close</span>
          <span className="font-mono text-[10px] tabular-nums text-zinc-700">{filtered.length}/{actions.length}</span>
        </div>
      </div>
    </div>
  );
}

/** Builds the command list from the live store (wired by the wrapper below). */
function useCommandActions(): CommandAction[] {
  const focusPrompt = useStudio((state) => state.focusPrompt);
  const toggleDrawer = useStudio((state) => state.toggleDrawer);
  const openDrawer = useStudio((state) => state.openDrawer);
  const refreshSessions = useStudio((state) => state.refreshSessions);
  const refreshTree = useStudio((state) => state.refreshTree);
  const setPreviewTab = useStudio((state) => state.setPreviewTab);
  const togglePreviewTab = useStudio((state) => state.togglePreviewTab);
  const toggleStreamCollapsed = useStudio((state) => state.toggleStreamCollapsed);
  const reconcilePreview = useStudio((state) => state.reconcilePreview);
  const bumpCacheBust = useStudio((state) => state.bumpCacheBust);

  return useMemo<CommandAction[]>(
    () => [
      {
        id: "run",
        label: "Run task…",
        hint: "focus prompt · ⌘↩",
        run: () => {
          useStudio.getState().setCommandOpen(false);
          focusPrompt();
        },
      },
      {
        id: "dev",
        label: "Toggle developer mode",
        hint: "provenance drawer · ⌘\\",
        run: () => {
          useStudio.getState().setCommandOpen(false);
          toggleDrawer();
        },
      },
      {
        id: "rewind",
        label: "Rewind / fork a step…",
        hint: "time-travel drawer",
        run: () => {
          useStudio.getState().setCommandOpen(false);
          openDrawer();
        },
      },
      {
        id: "stream",
        label: "Toggle execution log",
        hint: "collapse / expand",
        run: () => {
          useStudio.getState().setCommandOpen(false);
          toggleStreamCollapsed();
        },
      },
      {
        id: "preview",
        label: "Open deliverable preview",
        hint: "preview tab",
        run: () => {
          useStudio.getState().setCommandOpen(false);
          reconcilePreview();
          bumpCacheBust();
          setPreviewTab("preview");
        },
      },
      {
        id: "tab",
        label: "Toggle preview / files",
        hint: "switch tab",
        run: () => {
          useStudio.getState().setCommandOpen(false);
          togglePreviewTab();
        },
      },
      {
        id: "refresh",
        label: "Refresh workspace",
        hint: "sessions + tree + health",
        run: () => {
          useStudio.getState().setCommandOpen(false);
          void useStudio.getState().refreshHealth();
          void refreshSessions();
          void refreshTree();
        },
      },
    ],
    [
      focusPrompt,
      toggleDrawer,
      openDrawer,
      refreshSessions,
      refreshTree,
      setPreviewTab,
      togglePreviewTab,
      toggleStreamCollapsed,
      reconcilePreview,
      bumpCacheBust,
    ],
  );
}

export function CommandBar() {
  const commandOpen = useStudio((state) => state.commandOpen);
  const actions = useCommandActions();
  if (!commandOpen) return null;
  return <CommandBarDialog actions={actions} close={() => useStudio.getState().setCommandOpen(false)} />;
}
