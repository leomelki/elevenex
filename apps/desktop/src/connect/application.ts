import { ConnectWorkspace } from "./workspace";
import { DeviceDirectory } from "./directory";
import { clipboard, safeStorage, shell } from "electron";
import { readFile, writeFile, rm } from "node:fs/promises";
import { handleForWindow, sendToWindow, type TrustedSender } from "../ipc";
import type { RemoteManager } from "../remote/manager";
import { DesktopLink } from "./client";
import { connectTransport } from "./transport";
import type { BackendManager } from "../backend/manager";
import { connectHost } from "./host";
import { enroll, deviceRequest } from "./enrollment";

export async function registerConnect(
  backend: BackendManager,
  trusted: TrustedSender,
  file: string,
  monitor?: (changed: () => void) => () => void,
  remote?: RemoteManager,
) {
  const workspaces = new Map<number, ConnectWorkspace>();
  function reset(windowId: number) {
    if (login?.windowId === windowId) login.controller.abort();
    workspaces.get(windowId)?.close();
    workspaces.delete(windowId);
  }
  let unwatch: (() => void) | undefined;
  function networkChanged() {
    host?.networkChanged();
    for (const workspace of workspaces.values()) workspace.networkChanged();
  }
  function resetAll() {
    remote?.updateAccount([]);
    unwatch?.();
    unwatch = undefined;
    for (const id of workspaces.keys()) reset(id);
  }
  let directory: DeviceDirectory | undefined;
  let host: ReturnType<typeof connectHost> | undefined;
  let secret = "";
  let login:
    | {
        windowId: number;
        controller: AbortController;
        link?: Promise<string | null>;
      }
    | undefined;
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
    unwatch = monitor?.(networkChanged);
    void backend.start();
    host = connectHost(
      key,
      () => {
        const state = backend.snapshot();
        return state.phase === "ready"
          ? { url: state.url, version: state.version, headers: { "X-Elevenex-Code-Access": backend.codeAccess() ?? "" } }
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
      const workspace: ConnectWorkspace = new ConnectWorkspace(
        secret,
        directory.requireOnline(args[0]),
        (connected) => {
          if (workspaces.get(windowId) === workspace)
            sendToWindow(windowId, "connect:state", {
              scope: workspace.scope,
              connected,
            });
        },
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
      if (machines && remote) {
        const credential = secret;
        remote.updateAccount(machines, (device, signal) =>
          connectTransport(new DesktopLink(credential, device), signal));
        const hosts = new Map(remote.accountHosts().map(host => [host.deviceId, host.id]));
        return machines.map(machine => ({ ...machine, hostId: hosts.get(machine.id) }));
      }
      return machines;
    },
  );
  const stopCopy = handleForWindow(
    "connect:copy-sign-in-link",
    trusted,
    async (windowId, ...args) => {
      const current = login;
      if (args.length || current?.windowId !== windowId || !current.link)
        throw Error("No pending sign-in");
      const url = await current.link;
      if (!url || current.controller.signal.aborted || !current.link)
        throw Error("Sign-in expired");
      await clipboard.writeText(url);
    },
  );
  const stop = handleForWindow(
    "connect:access",
    trusted,
    async (windowId, ...args) => {
      const [action] = args;
      if (
        args.length !== 1 ||
        !["status", "google", "github", "disable", "cancel"].includes(action)
      )
        throw Error("Invalid access request");
      if (action === "cancel") {
        if (login?.windowId === windowId) login.controller.abort();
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
          const controller = new AbortController();
          // A copy request can arrive before the account service returns the URL.
          let ready!: (url: string | null) => void;
          login = {
            windowId,
            controller,
            link: new Promise((resolve) => {
              ready = resolve;
            }),
          };
          const key = await enroll(action, controller.signal, async (url) => {
            ready(url);
            // A failed or stalled browser launch must leave the callback alive.
            void shell.openExternal(url).catch(() => undefined);
          }).finally(() => {
            ready(null);
            if (login) login.link = undefined;
          });
          if (!controller.signal.aborted && (await secure()))
            await writeFile(file, await safeStorage.encryptStringAsync(key), {
              mode: 0o600,
            });
          if (controller.signal.aborted) {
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
        if (login?.controller.signal.aborted) return "cancelled";
        throw error;
      } finally {
        login = undefined;
        busy = false;
      }
    },
  );
  return {
    reset,
    networkChanged,
    dispose() {
      resetAll();
      stopClose();
      stopCopy();
      stopWorkspace();
      stop();
      stopOpen();
      stopDirectory();
      login?.controller.abort();
      lifetime.abort();
      host?.stop();
    },
  };
}
