import { ConnectWorkspace } from "./workspace";
import { DeviceDirectory } from "./directory";
import { safeStorage, shell } from "electron";
import { readFile, writeFile, rm } from "node:fs/promises";
import { handleForWindow, type TrustedSender } from "../ipc";
import type { BackendManager } from "../backend/manager";
import { connectHost } from "./host";
import { enroll, deviceRequest } from "./enrollment";

export async function registerConnect(
  backend: BackendManager,
  trusted: TrustedSender,
  file: string,
) {
  const workspaces = new Map<number, ConnectWorkspace>();
  function reset(windowId: number) {
    workspaces.get(windowId)?.close();
    workspaces.delete(windowId);
  }
  function resetAll() {
    for (const id of workspaces.keys()) reset(id);
  }
  let directory: DeviceDirectory | undefined;
  let host: ReturnType<typeof connectHost> | undefined;
  let secret = "";
  let login: AbortController | undefined;
  let busy = false;
  const lifetime = new AbortController();
  const secure = async () =>
    (await safeStorage.isAsyncEncryptionAvailable()) &&
    (process.platform !== "linux" ||
      safeStorage.getSelectedStorageBackend() !== "basic_text");
  function start(key: string) {
    if (lifetime.signal.aborted || !/^[-\w]{43}$/.test(key)) return;
    secret = key;
    directory = new DeviceDirectory(key, lifetime.signal);
    void backend.start();
    host = connectHost(
      key,
      () => {
        const state = backend.snapshot();
        return state.phase === "ready"
          ? { url: state.url, version: state.version, headers: {} }
          : null;
      },
      undefined,
      undefined,
      () => {
        if (secret !== key) return;
        host = undefined;
        directory = undefined;
        resetAll();
        secret = "";
        void rm(file, { force: true }).catch(() => undefined);
      },
    );
  }
  try {
    const encrypted = await readFile(file);
    if (await secure())
      start((await safeStorage.decryptStringAsync(encrypted)).result);
  } catch {
    /* No usable local sign-in. */
  }
  const stopOpen = handleForWindow(
    "connect:open-machine",
    trusted,
    (windowId, ...args) => {
      if (args.length !== 1 || !host || !directory)
        throw Error("Invalid machine request");
      const workspace = new ConnectWorkspace(
        secret,
        directory.requireOnline(args[0]),
      );
      reset(windowId);
      workspaces.set(windowId, workspace);
      return workspace.scope;
    },
  );
  const stopWorkspace = handleForWindow(
    "connect:workspace",
    trusted,
    async (windowId, ...args) => {
      const current = workspaces.get(windowId);
      if (args.length !== 2 || !current || args[0] !== current.scope)
        throw Error("Inactive workspace");
      const result = await current.request(args[1]);
      if (workspaces.get(windowId) !== current)
        throw Error("Expired workspace");
      return result;
    },
  );
  const stopClose = handleForWindow(
    "connect:close",
    trusted,
    (windowId, ...args) => {
      const current = workspaces.get(windowId);
      if (args.length !== 2 || !["observer", "workspace"].includes(args[1]))
        throw Error("Invalid close request");
      if (!current || current.scope !== args[0]) return;
      if (args[1] === "observer") current.cancelWait();
      else reset(windowId);
    },
  );
  const stopDirectory = handleForWindow(
    "connect:directory",
    trusted,
    async (_window, ...args) => {
      if (args.length) throw Error("Invalid directory request");
      if (!host || !directory) return null;
      const owner = host;
      const machines = await directory.read();
      if (owner !== host) return null;
      if (!machines) {
        owner.stop();
        host = undefined;
        directory = undefined;
        resetAll();
        secret = "";
        await rm(file, { force: true });
      }
      return machines;
    },
  );
  const stop = handleForWindow(
    "connect:access",
    trusted,
    async (_window, ...args) => {
      const [action] = args;
      if (
        args.length !== 1 ||
        !["status", "google", "github", "disable", "cancel"].includes(action)
      )
        throw Error("Invalid access request");
      if (action === "cancel") {
        login?.abort();
        return "cancelled";
      }
      if (busy) throw Error("Sign-in in progress");
      busy = true;
      try {
        if (action === "disable") {
          host?.stop();
          host = undefined;
          directory = undefined;
          resetAll();
          const previous = secret;
          secret = "";
          await rm(file, { force: true });
          if (previous)
            await deviceRequest("logout", {}, lifetime.signal, previous).catch(
              () => undefined,
            );
        }
        if (action === "google" || action === "github") {
          if (host) throw Error("Already signed in");
          login = new AbortController();
          const key = await enroll(action, login.signal, (url) =>
            shell.openExternal(url),
          );
          if (!login.signal.aborted && (await secure()))
            await writeFile(file, await safeStorage.encryptStringAsync(key), {
              mode: 0o600,
            });
          if (login.signal.aborted) {
            await rm(file, { force: true });
            await deviceRequest("logout", {}, lifetime.signal, key).catch(
              () => undefined,
            );
            return "cancelled";
          }
          start(key);
        }
        return host ? (host.online() ? "online" : "waiting") : "off";
      } catch (error) {
        if (login?.signal.aborted) return "cancelled";
        throw error;
      } finally {
        login = undefined;
        busy = false;
      }
    },
  );
  return {
    reset,
    dispose() {
      resetAll();
      stopClose();
      stopWorkspace();
      stop();
      stopOpen();
      stopDirectory();
      login?.abort();
      lifetime.abort();
      host?.stop();
    },
  };
}
