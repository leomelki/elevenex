import { DestroyRef, Injectable, inject, signal } from "@angular/core";

export interface Machine {
  id: string;
  name: string;
  online: boolean;
}
interface Directory {
  providers: string[];
  provider: string | null;
  machines: Machine[];
}
const origin = "https://relay.elevenex.app";

@Injectable()
export class Account {
  readonly directory = signal<Directory | null>(null);
  readonly failed = signal(false);
  private generation = 0;
  private active?: AbortController;
  constructor() {
    const timer = setInterval(() => {
      if (!document.hidden && !this.active && this.directory()?.provider)
        void this.refresh();
    }, 5000);
    const resume = () => {
      if (!document.hidden && !this.active) void this.refresh();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      clearInterval(timer);
      this.active?.abort();
    });
    void this.refresh();
  }
  async refresh() {
    this.active?.abort();
    const generation = ++this.generation;
    const controller = (this.active = new AbortController());
    try {
      const response = await fetch(origin + "/me", {
        credentials: "include",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw Error();
      const data: Directory = await response.json();
      if (
        !Array.isArray(data.machines) ||
        data.machines.length > 50 ||
        !Array.isArray(data.providers) ||
        data.machines.some(
          (m) =>
            typeof m.name !== "string" ||
            m.name.length > 64 ||
            typeof m.id !== "string" ||
            !/^[-\w]{43}$/.test(m.id) ||
            typeof m.online !== "boolean",
        )
      )
        throw Error();
      if (generation === this.generation) {
        this.directory.set(data);
        this.failed.set(false);
      }
    } catch {
      if (generation === this.generation) this.failed.set(true);
    } finally {
      if (generation === this.generation) this.active = undefined;
    }
  }
  async authorize(
    id: string,
    signal: AbortSignal,
  ): Promise<{ key: string; ticket: string }> {
    const response = await fetch(origin + "/machines/" + id, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw Error("Access denied");
    const grant = await response.json();
    if (typeof grant.ticket !== "string" || !/^[-\w]{43}$/.test(grant.ticket))
      throw Error("Invalid ticket");
    return grant;
  }
  async change(action: "remove" | "logout", id = "") {
    const response = await fetch(
      origin + (action === "logout" ? "/logout" : "/machines/" + id),
      {
        method: action === "remove" ? "DELETE" : "POST",
        credentials: "include",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) throw Error("Could not save this change.");
    if (action === "logout") this.directory.set(null);
    await this.refresh();
  }
}
