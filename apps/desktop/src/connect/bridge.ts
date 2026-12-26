import { PassThrough, Writable } from "node:stream";
import { Wire } from "../remote/wire";

/** One ordered, encrypted wire per authenticated desktop. Waiting for the
 * socket write callback propagates pressure back to SocketChannels. */
export class RelayBridge {
  private readonly input = new PassThrough({ highWaterMark: 256 * 1024 });
  readonly wire: Wire;
  constructor(send: (bytes: Buffer) => Promise<void>, drop: () => void) {
    const output = new Writable({
      highWaterMark: 128 * 1024,
      write(bytes: Buffer, _encoding, done) {
        try {
          void send(bytes).then(() => done(), () => { done(); drop(); });
        } catch { done(); drop(); }
      },
    });
    this.wire = new Wire(this.input, output);
    this.wire.once("closed", () => {
      this.input.destroy();
      output.destroy();
      drop();
    });
  }
  receive(bytes: Buffer) {
    if (!bytes.length || !this.input.write(bytes)) this.wire.close();
  }
}
