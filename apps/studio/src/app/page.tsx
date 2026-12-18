"use client";

import { useEffect } from "react";
import { useStudio } from "@/lib/store";
import { Header } from "@/components/studio/header";
import { LeftRail } from "@/components/studio/left-rail";
import { CenterPane } from "@/components/studio/center-pane";
import { DevDrawer } from "@/components/studio/dev-drawer";
import { CommandBar } from "@/components/studio/command-bar";

/**
 * AETHER studio — a single-page, three-pane runtime console: sessions and the
 * workspace tree on the left, the goal prompt / execution stream / deliverable
 * preview in the center, and the Developer Mode provenance drawer (DAG +
 * time-travel inspector) sliding in from the right. Normal runs stay clean and
 * token-lean; the WH graph is only compiled when Developer Mode is opened.
 */
export default function Home() {
  const refreshHealth = useStudio((state) => state.refreshHealth);
  const refreshSessions = useStudio((state) => state.refreshSessions);
  const refreshTree = useStudio((state) => state.refreshTree);
  const refreshModels = useStudio((state) => state.refreshModels);

  useEffect(() => {
    void refreshHealth();
    void refreshSessions();
    void refreshTree();
    void refreshModels();
    const interval = window.setInterval(() => {
      void useStudio.getState().refreshHealth();
      void useStudio.getState().refreshModels();
    }, 15000);
    return () => window.clearInterval(interval);
  }, [refreshHealth, refreshSessions, refreshTree, refreshModels]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const { commandOpen, setCommandOpen, forkOpen, setForkOpen } = useStudio.getState();
        if (commandOpen) {
          event.preventDefault();
          setCommandOpen(false);
        } else if (forkOpen) {
          event.preventDefault();
          setForkOpen(false);
        }
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        const { commandOpen, setCommandOpen } = useStudio.getState();
        setCommandOpen(!commandOpen);
      } else if (event.key === "\\") {
        event.preventDefault();
        useStudio.getState().toggleDrawer();
      } else if (event.key === "Enter") {
        event.preventDefault();
        const state = useStudio.getState();
        // While the fork dialog is open, ⌘↩ launches THE FORK — never a
        // second, unrelated fresh run of the main prompt.
        if (state.forkOpen) {
          if (state.forkText.trim().length > 0 && !state.running && !state.forkWorking) {
            void state.startFork();
          }
        } else {
          void state.startRun();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-surface-1 text-zinc-50">
      <Header />
      <div className="relative flex min-h-0 flex-1">
        <LeftRail />
        <CenterPane />
        <DevDrawer />
      </div>
      <CommandBar />
    </div>
  );
}
