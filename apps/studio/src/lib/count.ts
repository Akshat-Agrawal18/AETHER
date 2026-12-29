/**
 * Anonymous user count. Only the installed app counts (the launcher sets
 * AETHER_INSTALLED), only after the person has seen the notice, at most once a
 * day, and never when switched off or when DO_NOT_TRACK=1. What is sent: the
 * product name, a random number made on this computer, and the system.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const URL_TRACK = "https://vqpaedwnplaidxbchcww.supabase.co/functions/v1/track";

interface Saved {
  on?: boolean;
  seen?: boolean;
  id?: string;
  last?: string;
}

export interface CountState {
  active: boolean;
  on: boolean;
  seen: boolean;
}

const active = () =>
  process.env.AETHER_INSTALLED === "1" &&
  process.env.DO_NOT_TRACK !== "1" &&
  Boolean(process.env.AETHER_WORKSPACE);

const file = () => path.join(process.env.AETHER_WORKSPACE ?? "", "count.json");

function load(): Saved {
  try {
    return JSON.parse(readFileSync(file(), "utf8")) as Saved;
  } catch {
    return {};
  }
}

function save(saved: Saved): boolean {
  try {
    mkdirSync(path.dirname(file()), { recursive: true });
    writeFileSync(file(), JSON.stringify(saved), { mode: 0o600 });
    return true;
  } catch {
    return false; // Counting must never break the app.
  }
}

export function countState(): CountState {
  const saved = load();
  return { active: active(), on: saved.on !== false, seen: saved.seen === true };
}

export function setCounting(on: boolean): CountState {
  if (active()) save({ ...load(), on, seen: true });
  return countState();
}

export function countUser(send: typeof fetch = fetch): void {
  if (!active()) return;
  const saved = load();
  const today = new Date().toISOString().slice(0, 10);
  if (saved.seen !== true || saved.on === false || saved.last === today) return;
  const id = saved.id ?? randomUUID();
  if (!save({ ...saved, id, last: today })) return;
  const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
  void send(URL_TRACK, {
    method: "POST",
    body: JSON.stringify({ p: "aether", k: "user", id, os }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => undefined);
}
