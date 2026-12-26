/** Headless entry point. Run beside an existing local Elevenex backend. */
import { monitorNetwork } from "../remote/network-monitor";
import { enroll } from "./enrollment";
import { readFile, writeFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectHost } from "./host";

async function main() {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Provide the loopback backend port.");
  const file = join(homedir(), ".elevenex-device");
  const secret = await readFile(file, "utf8").catch(
    async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      const provider = process.argv[3] ?? "github";
      if (provider !== "github" && provider !== "google")
        throw Error("Choose google or github");
      const key = await enroll(provider, new AbortController().signal);
      await writeFile(file, key, { flag: "wx", mode: 0o600 });
      return key;
    },
  );
  if (!/^[\w-]{43}$/.test(secret)) throw Error("Invalid local key");
  const host = connectHost(
    secret,
    () => ({
      url: "http://127.0.0.1:" + port,
      version: "local",
      headers: {},
    }),
    undefined,
    undefined,
    () => {
      unwatch();
      console.log("This server was signed out. Start it again to sign in.");
      void rm(file, { force: true });
    },
  );
  const unwatch = monitorNetwork(() => true, host.networkChanged);
  const stop = () => {
    unwatch();
    host.stop();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
void main();
