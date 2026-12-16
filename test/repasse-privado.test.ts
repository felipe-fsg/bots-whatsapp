import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db.js';
import { Runtime } from '../src/core/runtime.js';
import { parseWhatsmeowEvent } from '../src/core/whatsapp/whatsmeow.js';
import { modules } from '../src/modules/index.js';
import { features } from '../src/features/index.js';
import { event, FakeAi, FakePlaces, FakeWhatsApp, freshDb } from './helpers.js';

describe('repasse de conversas privadas', () => {
  let sql: Sql;
  let runtime: Runtime;
  let conn: string;
  const at = new Date('2026-12-16T12:00:00Z');

  beforeEach(async () => {
    sql = await freshDb();
    const [c] = await sql`
      insert into wa_connections (label, token_env, forward_url, forward_chats, private_forward_url)
      values ('Número', 'AVISA_TOKEN_TESTE', 'https://n8n.exemplo/webhook', ${['120363111111111111@g.us']}, 'https://rh.exemplo/webhook/avisa?key=x')
      returning id`;
    conn = c!.id;
    runtime = new Runtime({
      sql, modules, features, ai: new FakeAi(), places: new FakePlaces(),
      log: { info() {}, warn() {}, error: (o) => console.error(o) },
      now: () => at, providerFor: () => new FakeWhatsApp(),
    });
  });
  afterEach(async () => {
    await sql.end();
  });

  async function send(chat: string, isGroup: boolean) {
    const ev = event({ chat, phone: '5511988887777', at: at.toISOString(), text: 'oi' });
    ev.event.Info.IsGroup = isGroup;
    const urls: string[] = [];
    const r = await runtime.handle(conn, parseWhatsmeowEvent(ev)!, async (url) => void urls.push(url));
    return { r, urls };
  }

  it('conversa privada vai para o private_forward_url', async () => {
    expect(await send('5511988887777@s.whatsapp.net', false)).toEqual({ r: 'forwarded', urls: ['https://rh.exemplo/webhook/avisa?key=x'] });
  });

  it('grupo sem bot continua indo para o forward_url (só os grupos da lista)', async () => {
    expect(await send('120363111111111111@g.us', true)).toEqual({ r: 'forwarded', urls: ['https://n8n.exemplo/webhook'] });
    expect(await send('120363222222222222@g.us', true)).toEqual({ r: 'ignored', urls: [] });
  });

  it('sem private_forward_url, a conversa privada segue a regra antiga', async () => {
    await sql`update wa_connections set private_forward_url = null`;
    runtime.invalidate();
    expect((await send('5511988887777@s.whatsapp.net', false)).r).toBe('ignored');
  });
});
