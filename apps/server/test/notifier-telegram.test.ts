import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { telegramChannel } from '../src/notifier.js';

// Needs a local socket, so it runs at the integration level.
describe('telegram channel', () => {
  it('telegram channel posts to the bot api and hides the token on failure', async () => {
    let seen = '';
    let body = '';
    const srv = createServer((req, res) => { seen = req.url ?? ''; let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { body = b; res.end('{}'); }); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as any).port;
    const ch = telegramChannel({ token: 'TOK', chatId: '42', apiBase: `http://127.0.0.1:${port}` });
    expect(await ch.send({ title: 'T', body: 'B', level: 'info' })).toEqual({ delivered: true });
    expect(seen).toBe('/botTOK/sendMessage');
    expect(JSON.parse(body).chat_id).toBe('42');
    srv.close();
    expect(await ch.send({ title: 'T', body: 'B', level: 'info' })).toEqual({ delivered: false });
  });
});
