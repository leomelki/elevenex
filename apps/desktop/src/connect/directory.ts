import type { AccountMachine } from "@elevenex/shared";
import { deviceRequest } from "./enrollment";

/** One per enrolled computer, shared by all windows. Never trust a renderer-supplied URL. */
export class DeviceDirectory {
  private online = new Set<string>();
  private reading?: Promise<readonly AccountMachine[] | null>;
  constructor(
    private readonly credential: string,
    private readonly signal: AbortSignal,
  ) {}
  requireOnline(id: unknown): string {
    if (this.signal.aborted || typeof id !== "string" || !this.online.has(id))
      throw Error("Unknown account machine");
    return id;
  }
  read() {
    return (this.reading ??= this.refresh().finally(() => {
      this.reading = undefined;
    }));
  }
  private async refresh() {
    const result = await deviceRequest(
      "directory",
      {},
      this.signal,
      this.credential,
    );
    if ("revoked" in result) return null;
    const machines = parseDirectory(result);
    this.online = new Set(
      machines.filter((m) => !m.current && m.online).map((m) => m.id),
    );
    return machines;
  }
}
export function parseDirectory(result: object): readonly AccountMachine[] {
  if (
    !("machines" in result) ||
    !Array.isArray(result.machines) ||
    result.machines.length > 50
  )
    throw Error("Invalid device directory");
  const seen = new Set<string>();
  const machines = result.machines.map((row: unknown): AccountMachine => {
    if (
      !row ||
      typeof row !== "object" ||
      !("id" in row) ||
      typeof row.id !== "string" ||
      !/^[\w-]{43}$/.test(row.id) ||
      seen.has(row.id) ||
      !("kind" in row) ||
      (row.kind !== "computer" && row.kind !== "server") ||
      !("name" in row) ||
      typeof row.name !== "string" ||
      row.name.length > 64 ||
      !("current" in row) ||
      typeof row.current !== "boolean" ||
      !("online" in row) ||
      typeof row.online !== "boolean"
    )
      throw Error("Invalid computer");
    seen.add(row.id);
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      online: row.online,
      current: row.current,
    };
  });

  return machines;
}
