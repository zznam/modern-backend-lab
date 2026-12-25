import net from 'node:net';

/**
 * Stands in front of a real server so a test can break the connection without touching a shared
 * service. `refuse` drops every connection; `freeze` accepts connections and never answers.
 */
export async function startTcpProxy(serverUrl: string, defaultPort: number) {
  const target = new URL(serverUrl);
  const sockets = new Set<net.Socket>();
  let mode: 'forward' | 'refuse' | 'freeze' = 'forward';
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
  };
  const proxy = net.createServer(client => {
    track(client);
    if (mode === 'refuse') client.destroy();
    if (mode !== 'forward') return;
    const upstream = net.connect(Number(target.port || defaultPort), target.hostname);
    track(upstream);
    for (const socket of [client, upstream]) socket.on('close', () => { client.destroy(); upstream.destroy(); });
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const url = new URL(serverUrl);
  url.hostname = '127.0.0.1';
  url.port = String((proxy.address() as net.AddressInfo).port);
  return {
    url: url.toString(),
    connections: () => sockets.size,
    /** Existing connections are cut, so the change applies to everyone at once. */
    set(next: typeof mode) { mode = next; for (const socket of sockets) socket.destroy(); },
    async close() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => proxy.close(resolve)); },
  };
}
