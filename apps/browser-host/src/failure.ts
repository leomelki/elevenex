/** Something the engine passes on to whoever asked, by its code. Everything
 * else that goes wrong may quote pages or paths and is only logged. */
export class Failure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'Failure';
  }
}
