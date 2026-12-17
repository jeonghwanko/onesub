/**
 * Guards vitest.setup.ts: test servers must listen on 127.0.0.1 only. On the
 * wildcard address, macOS can hand out a port another process holds on
 * 127.0.0.1, and unrelated tests then fail at random.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';

describe('test servers', () => {
  it('listen(0) binds 127.0.0.1 and has an address straight away', async () => {
    const server = express().listen(0);
    expect((server.address() as AddressInfo | null)?.address).toBe('127.0.0.1');
    await new Promise((resolve) => server.close(resolve));
  });

  it('listen(0, callback) still calls back once listening', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    expect(server.listening).toBe(true);
    await new Promise((resolve) => server.close(resolve));
  });

  it('supertest servers bind 127.0.0.1 too', async () => {
    const app = express().get('/', (req, res) => {
      res.json({ address: req.socket.localAddress });
    });
    // A dual-stack wildcard socket reports ::ffff:127.0.0.1 here.
    expect((await request(app).get('/')).body).toEqual({ address: '127.0.0.1' });
  });
});
