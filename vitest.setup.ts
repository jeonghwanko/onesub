import net from 'node:net';

/**
 * Binds test servers that ask for "any free port" to 127.0.0.1.
 *
 * `listen(0)` binds the wildcard address. On macOS that can return a port which
 * another process already holds on 127.0.0.1, and requests to
 * `http://127.0.0.1:<port>` then reach that process: random 404s, "socket hang
 * up" and "other side closed" in unrelated tests. Asking for a port on
 * 127.0.0.1 itself never returns one that is taken there.
 *
 * `listen(0, '127.0.0.1')` resolves the host first, so `address()` is null until
 * the next tick, and both supertest and our helpers read it immediately.
 * `_listen2` is Node's own synchronous bind step. It is internal, so
 * test-server-address.test.ts fails if a Node release changes it.
 */
type ListenNow = (address: string, port: number, addressType: 4, backlog: number) => void;

const listen = net.Server.prototype.listen;

net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
  const [port, callback] = args;
  const listenNow = (this as unknown as { _listen2?: ListenNow })._listen2;
  const anyFreePort =
    port === 0 && (args.length === 1 || (args.length === 2 && (callback === undefined || typeof callback === 'function')));
  if (!anyFreePort || !listenNow) return Reflect.apply(listen, this, args);

  if (typeof callback === 'function') this.once('listening', callback as () => void);
  listenNow.call(this, '127.0.0.1', 0, 4, 511);
  return this;
} as typeof listen;
