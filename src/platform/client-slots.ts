/** Counts what each client holds open now, such as connections. A client that holds nothing takes no memory. */
export class ClientSlots {
  private readonly held = new Map<string, number>();

  count(client: string): number {
    return this.held.get(client) ?? 0;
  }

  /** Returns the function that gives the slot back, or null when the client has reached the limit. */
  take(client: string, limit: number): (() => void) | null {
    if (this.count(client) >= limit) return null;
    this.held.set(client, this.count(client) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = this.count(client) - 1;
      if (left > 0) this.held.set(client, left);
      else this.held.delete(client);
    };
  }
}
