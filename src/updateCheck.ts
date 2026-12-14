import { useSyncExternalStore } from "react";

export type FailReason = "network" | "manifest" | "signature" | "other";

export type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; version: string }
  | { kind: "installing"; version: string; progress: number }
  | { kind: "failed"; reason: FailReason; detail: string; phase: "check" | "install" };

export interface UpdateHandle {
  version: string;
  available?: boolean;
  downloadAndInstall: (
    onEvent: (e: { event: string; data?: { contentLength?: number; chunkLength?: number } }) => void
  ) => Promise<void>;
}

export interface UpdateDeps {
  check: () => Promise<UpdateHandle | null>;
  relaunch: () => Promise<void>;
  storage: Pick<Storage, "getItem" | "setItem">;
  now: () => number;
  online?: () => boolean;
}

const OK_KEY = "nimbus-update-ok";

export function classifyUpdateError(e: unknown, online = true): FailReason {
  const s = String(e).toLowerCase();
  if (/signature|minisign|pubkey|public key/.test(s)) return "signature";
  if (!online) return "network";
  if (/error sending request|network|connect|dns|resolve|timed out|timeout|offline|unreachable|failed to fetch/.test(s)) return "network";
  if (/json|manifest|deserial|pars|invalid|malformed|release/.test(s)) return "manifest";
  return "other";
}

export class UpdateController {
  private state: UpdateState = { kind: "idle" };
  private handle: UpdateHandle | null = null;
  private inflight: Promise<void> | null = null;
  private listeners = new Set<() => void>();

  constructor(private deps: UpdateDeps) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  getState = (): UpdateState => this.state;

  lastSuccess(): number | null {
    const v = Number(this.deps.storage.getItem(OK_KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  }

  hasPending(): boolean {
    return this.handle !== null;
  }

  pendingVersion(): string | null {
    return this.handle?.version ?? null;
  }

  private set(s: UpdateState): void {
    this.state = s;
    this.listeners.forEach((l) => l());
  }

  check(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.state.kind === "installing") return Promise.resolve();
    this.set({ kind: "checking" });
    this.inflight = (async () => {
      try {
        const u = await this.deps.check();
        this.deps.storage.setItem(OK_KEY, String(this.deps.now()));
        if (u && u.available !== false) {
          this.handle = u;
          this.set({ kind: "available", version: u.version });
        } else {
          this.handle = null;
          this.set({ kind: "latest" });
        }
      } catch (e) {
        this.set({ kind: "failed", reason: classifyUpdateError(e, this.deps.online?.() ?? true), detail: String(e), phase: "check" });
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  async install(): Promise<void> {
    const h = this.handle;
    if (!h || this.state.kind === "installing" || this.state.kind === "checking") return;
    let total = 0;
    let got = 0;
    this.set({ kind: "installing", version: h.version, progress: 0 });
    try {
      await h.downloadAndInstall((e) => {
        if (e.event === "Started") total = e.data?.contentLength ?? 0;
        else if (e.event === "Progress") {
          got += e.data?.chunkLength ?? 0;
          if (total) this.set({ kind: "installing", version: h.version, progress: Math.round((got / total) * 100) });
        }
      });
    } catch (e) {
      this.set({ kind: "failed", reason: classifyUpdateError(e, this.deps.online?.() ?? true), detail: String(e), phase: "install" });
      return;
    }
    try {
      await this.deps.relaunch();
    } catch (e) {
      this.set({ kind: "failed", reason: classifyUpdateError(e, this.deps.online?.() ?? true), detail: String(e), phase: "install" });
    }
  }
}

export function useUpdateState(c: UpdateController): UpdateState {
  return useSyncExternalStore(c.subscribe, c.getState);
}
