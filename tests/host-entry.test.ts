import { existsSync, readFileSync } from 'node:fs';
import { Server } from 'node:http';
import { expect, it } from 'vitest';
import entry from '../src/server.js';

it('keeps the HTTP server as the function host entry with WebSocket upgrades', () => {
  // Vercel selected src/app.ts ahead of src/server.ts when both existed.
  for (const file of ['src/app.ts', 'src/app.js']) {
    expect(existsSync(file), file + ' shadows the server entry').toBe(false);
  }
  expect(readFileSync('src/server.ts', 'utf8')).toContain("import 'express';");
  expect(entry).toBeInstanceOf(Server);
  expect(entry.listenerCount('upgrade')).toBeGreaterThan(0);
  expect(entry.listening).toBe(false);
});
