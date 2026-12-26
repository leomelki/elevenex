import { bridgeTransport } from "../remote/bridge-transport";
import type { RemoteTransport } from "../remote/bootstrap";
import { failure } from "../remote/failure";
import { AccessDenied } from "./enrollment";
import { DesktopLink } from "./client";

/** One authorization per transport generation. Only RemoteConnection redials. */
export async function connectTransport(
  link: DesktopLink,
  signal: AbortSignal,
): Promise<RemoteTransport & { version: string }> {
  try {
    const session = await link.nativeSession(AbortSignal.any([signal, AbortSignal.timeout(12000)]));
    signal.throwIfAborted();
    const hello = session.greeting;
    if (hello === null)
      throw failure("runtime", "unavailable", "Waiting for Elevenex to start.", "retry", true);
    if (!hello || typeof hello !== "object" ||
        !("instance" in hello) || typeof hello.instance !== "string" || !/^[a-f0-9-]{36}$/.test(hello.instance) ||
        !("version" in hello) || typeof hello.version !== "string" || !/^[a-f0-9]{40}$/.test(hello.version))
      throw failure("application", "compatibility", "Update Elevenex on the other computer to open this workspace.", "retry");
    const wire = session.openBridge();
    const exited = new Promise<void>(resolve => wire.once("closed", resolve));
    const { instance, version } = hello;
    const transport = bridgeTransport(wire, {
      type: "hello", version, instance, ready: true, agentForwarding: false, browserProxy: true, appBinary: true,
    }, exited, async () => link.close(), undefined, true);
    return {
      ...transport, version,
      // The authenticated greeting identifies this peer. The coordinator's
      // /api/info request checks the live backend over the entire data path.
      health: async () => ({ ready: session.available, instance }),
    };
  } catch (error) {
    link.close();
    if (error instanceof AccessDenied)
      throw failure("authentication", "authentication", "Access expired. Check your Elevenex account.", "retry");
    throw error;
  }
}
