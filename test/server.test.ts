import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { AvisaClient } from '../src/core/whatsapp/avisa.js';
import { event, world, type World } from './helpers.js';

const SECRET = 'segredo-de-teste-123456';
let w: World;
afterEach(async () => {
  await w?.sql.end();
});

describe('webhook da AvisaAPI', () => {
  it('recusa sem a chave e aceita multipart com a foto', async () => {
    w = await world({ challenge: { require_location: false } });
    const app = buildServer(w.runtime, { secret: SECRET });
    const url = `/webhook/avisa/${w.connectionId}`;

    expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401);

    const ev = event({ id: 'MP1', phone: '5511911111111', at: '2026-11-09T12:00:00Z', image: { sha: 'mp', caption: '#agua' } });
    const boundary = 'xyz';
    const body =
      `--${boundary}\r\nContent-Disposition: form-data; name="jsonData"\r\n\r\n${JSON.stringify(ev)}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="foto.jpg"\r\nContent-Type: image/jpeg\r\n\r\nFOTO\r\n` +
      `--${boundary}--\r\n`;
    const res = await app.inject({
      method: 'POST',
      url: `${url}?key=${SECRET}`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.json()).toEqual({ ok: true, result: 'handled' });
    await w.runtime.idle();
    const [row] = await w.sql`select status from splinter_checkins where provider_msg_id = 'MP1'`;
    expect(row?.status).toBe('valido');

    const json = await app.inject({ method: 'POST', url: `${url}?key=${SECRET}`, payload: { jsonData: JSON.stringify(event({ phone: '1', at: '2026-11-09T12:00:00Z', chat: 'outro@g.us', text: 'oi' })) } });
    expect(json.json()).toEqual({ ok: true, result: 'ignored' });
    // formulário simples e texto puro também são aceitos
    const ev2 = JSON.stringify(event({ id: 'F1', phone: '5511911111111', at: '2026-11-10T12:00:00Z', text: '#ranking' }));
    const form = await app.inject({ method: 'POST', url: `${url}?key=${SECRET}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ jsonData: ev2 }).toString() });
    expect(form.json()).toEqual({ ok: true, result: 'handled' });
    const ev3 = JSON.stringify(event({ id: 'F2', phone: '5511911111111', at: '2026-11-10T12:00:00Z', text: '#ranking' }));
    const plain = await app.inject({ method: 'POST', url: `${url}?key=${SECRET}`, headers: { 'content-type': 'text/plain' }, payload: ev3 });
    expect(plain.json()).toEqual({ ok: true, result: 'handled' });
    await w.runtime.idle();
    await app.close();
  });
});

describe('AvisaClient.removeParticipant', () => {
  it('chama /group/update com action remove e falha quando a resposta traz erro', async () => {
    const calls: { url: string; body: any }[] = [];
    let reply: unknown = { status: true, data: { success: true } };
    const fake = (async (url: string, init: any) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(reply));
    }) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake);
    await c.removeParticipant('123@g.us', '5511922222222:12@s.whatsapp.net');
    expect(calls[0]).toEqual({
      url: 'https://api.exemplo/api/group/update',
      body: { groupId: '123@g.us', participants: ['5511922222222@s.whatsapp.net'], action: 'remove' },
    });
    reply = { status: true, data: { code: 500, success: true } };
    await expect(c.removeParticipant('123@g.us', '5511922222222')).rejects.toThrow('não removeu');
  });
});

describe('AvisaClient.setAdminsOnly', () => {
  it('tenta as rotas até o grupo mudar e lembra a que funcionou', async () => {
    const calls: string[] = [];
    let announce = false;
    const fake = (async (url: string, init: any) => {
      const path = url.replace('https://api.exemplo/api', '');
      calls.push(`${init.method} ${path}`);
      if (path === '/group/list') return new Response(JSON.stringify({ data: { Groups: [{ JID: '123@g.us', IsAnnounce: announce }] } }));
      if (path === '/group/announce') return new Response('not found', { status: 404 });
      const body = JSON.parse(init.body);
      if (path === '/group/update') announce = body.action === 'announcement';
      return new Response(JSON.stringify({ status: true }));
    }) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake);
    await c.setAdminsOnly('123@g.us', true);
    expect(announce).toBe(true);
    expect(calls).toEqual(['POST /group/announce', 'POST /group/update', 'GET /group/list']);
    calls.length = 0;
    await c.setAdminsOnly('123@g.us', false);
    expect(announce).toBe(false);
    expect(calls).toEqual(['POST /group/update', 'GET /group/list']);
  });

  it('falha quando nenhuma rota muda o grupo', async () => {
    const fake = (async (url: string) =>
      url.endsWith('/group/list')
        ? new Response(JSON.stringify({ data: { Groups: [{ JID: '123@g.us', IsAnnounce: false }] } }))
        : new Response(JSON.stringify({ status: true }))) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake, [0, 0]);
    await expect(c.setAdminsOnly('123@g.us', true)).rejects.toThrow('não mudou o grupo');
  });

  it('confere de novo quando a lista demora para mostrar o grupo fechado', async () => {
    let lists = 0;
    let posts = 0;
    const fake = (async (url: string) => {
      if (!url.endsWith('/group/list')) return posts++, new Response(JSON.stringify({ status: true }));
      lists++;
      return new Response(JSON.stringify({ data: { Groups: [{ JID: '123@g.us', IsAnnounce: lists > 1 }] } }));
    }) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake, [0, 0]);
    expect(await c.setAdminsOnly('123@g.us', true)).toBe('ok');
    expect(lists).toBe(2);
    expect(posts).toBe(1); // a primeira rota já tinha funcionado
  });

  it('confere numa lista nova, não numa consulta antiga que ainda estava a caminho', async () => {
    let announce = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let lists = 0;
    let posts = 0;
    const fake = (async (url: string) => {
      if (url.endsWith('/group/list')) {
        const snapshot = announce;
        if (++lists === 1) await gate; // consulta antiga, feita antes de fechar
        return new Response(JSON.stringify({ data: { Groups: [{ JID: '123@g.us', IsAnnounce: snapshot }] } }));
      }
      announce = true;
      posts++;
      return new Response(JSON.stringify({ status: true }));
    }) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake, [0, 0]);
    const old = c.communityOf('123@g.us').catch(() => null);
    const closing = c.setAdminsOnly('123@g.us', true);
    await new Promise((r) => setTimeout(r, 10));
    release();
    await old;
    expect(await closing).toBe('ok');
    expect(posts).toBe(1);
  });

  it('diz "unverified" quando a AvisaAPI aceita mas a lista não traz o grupo', async () => {
    const fake = (async (url: string) =>
      url.endsWith('/group/list') ? new Response(JSON.stringify({ data: { Groups: [] } })) : new Response(JSON.stringify({ status: true }))) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake);
    const trace: string[] = [];
    expect(await c.setAdminsOnly('123@g.us', true, trace)).toBe('unverified');
    expect(trace).toHaveLength(3);
    expect(trace[0]).toContain('/group/announce: respondeu');
  });
});

describe('AvisaClient.communityOf', () => {
  it('acha a comunidade e o grupo de avisos pela lista de grupos', async () => {
    const groups = [
      { JID: 'sub@g.us', Name: 'Rolês', LinkedParentJID: 'com@g.us', IsDefaultSubGroup: false },
      { JID: 'com@g.us', Name: 'Turma', IsParent: true, LinkedParentJID: '' },
      { JID: 'avisos@g.us', Name: 'Turma', LinkedParentJID: 'com@g.us', IsDefaultSubGroup: true, Participants: [{ JID: '5511999990000@s.whatsapp.net', IsAdmin: true }] },
      { JID: 'solto@g.us', Name: 'Solto', LinkedParentJID: '' },
    ];
    const fake = (async () => new Response(JSON.stringify({ data: { Groups: groups } }))) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake);
    expect(await c.communityOf('sub@g.us', '5511999990000')).toEqual({ parentJid: 'com@g.us', name: 'Turma', groupName: 'Rolês', announceJid: 'avisos@g.us', botIsAdmin: true });
    expect(await c.communityOf('sub@g.us', '5511888880000')).toMatchObject({ announceJid: 'avisos@g.us' });
    expect(await c.communityOf('solto@g.us')).toBeNull();
    await expect(c.communityOf('outro@g.us')).rejects.toThrow('não aparece na lista');
    const vazio = (async () => new Response(JSON.stringify({ status: true, data: { code: 500, data: [], success: true } }))) as unknown as typeof fetch;
    await expect(new AvisaClient('https://api.exemplo/api', 'tok', vazio).communityOf('sub@g.us')).rejects.toThrow('não devolveu a lista');
  });
});

describe('AvisaClient.communityGroups', () => {
  it('lista os grupos da mesma comunidade com os membros', async () => {
    const groups = [
      { JID: 'sub@g.us', Name: 'Rolês', LinkedParentJID: 'com@g.us', Participants: [{ JID: '5511911111111@s.whatsapp.net', IsAdmin: true }] },
      { JID: 'com@g.us', Name: 'Turma', IsParent: true, LinkedParentJID: '' },
      { JID: 'avisos@g.us', Name: 'Turma', LinkedParentJID: 'com@g.us', IsDefaultSubGroup: true },
      { JID: 'outra@g.us', Name: 'Outra', LinkedParentJID: 'x@g.us' },
      { JID: 'solto@g.us', Name: 'Solto', LinkedParentJID: '' },
    ];
    let n = 0;
    const fake = (async () => {
      n++;
      return new Response(JSON.stringify({ data: { Groups: groups } }));
    }) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake);
    const r = await c.communityGroups('sub@g.us');
    expect(r?.parentJid).toBe('com@g.us');
    expect(r?.name).toBe('Turma');
    expect(r?.groups.map((g) => [g.jid, g.isParent, g.isAnnounce])).toEqual([
      ['sub@g.us', false, false],
      ['com@g.us', true, false],
      ['avisos@g.us', false, true],
    ]);
    expect(r?.groups[0]!.members[0]).toMatchObject({ phone: '5511911111111', admin: true });
    expect(await c.communityGroups('solto@g.us')).toBeNull();
    expect(n).toBe(1);
    await c.communityGroups('sub@g.us', true);
    expect(n).toBe(2);
  });
});

describe('AvisaClient lista de grupos', () => {
  it('guarda a lista e não consulta de novo a cada grupo', async () => {
    let n = 0;
    const fake = (async () => {
      n++;
      return new Response(JSON.stringify({ data: { Groups: [{ JID: '1@g.us', Participants: [{ JID: '5511999999999@s.whatsapp.net' }] }, { JID: '2@g.us' }] } }));
    }) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake);
    await Promise.all([c.listGroupMembers('1@g.us'), c.listGroupMembers('2@g.us')]);
    expect(await c.listGroupMembers('1@g.us')).toHaveLength(1);
    expect(n).toBe(1);
  });

  it('depois de um 429 do WhatsApp, para de consultar e usa a última lista', async () => {
    let n = 0;
    let fail = false;
    const fake = (async () => {
      n++;
      if (fail) return new Response(JSON.stringify({ code: 500, error: 'info query returned status 429: rate-overlimit' }), { status: 500 });
      return new Response(JSON.stringify({ data: { Groups: [{ JID: '1@g.us', Participants: [{ JID: '5511999999999@s.whatsapp.net' }] }] } }));
    }) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake);
    let t = 0;
    (c as any).now = () => t;
    await c.listGroupMembers('1@g.us');
    fail = true;
    t = AvisaClient.GROUPS_TTL_MS + 1;
    expect(await c.listGroupMembers('1@g.us')).toHaveLength(1); // falhou, usou a guardada
    expect(n).toBe(2);
    t += 60_000;
    await c.listGroupMembers('1@g.us');
    expect(n).toBe(2); // em pausa: nem tentou
    t += AvisaClient.GROUPS_COOLDOWN_MS;
    fail = false;
    await c.listGroupMembers('1@g.us');
    expect(n).toBe(3);
  });
});
