import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { event, world, type World } from './helpers.js';

const SECRET = 'segredo-de-teste-123456';
let w: World;
afterEach(async () => {
  await w?.sql.end();
});

describe('piloto modo sombra', () => {
  it('registra o que chega pela AvisaAPI e pelo WuzAPI sem o WuzAPI responder nada', async () => {
    w = await world({ challenge: { require_location: false } });
    const app = buildServer(w.runtime, { secret: SECRET });

    // WuzAPI exige a chave
    expect((await app.inject({ method: 'POST', url: '/webhook/sombra', payload: {} })).statusCode).toBe(401);

    const foto = event({ id: 'S1', phone: '5511911111111', at: '2026-12-02T09:49:00Z', image: { sha: 's1', caption: '#treino' } });
    const texto = event({ id: 'S2', phone: '5511911111111', at: '2026-12-02T09:49:10Z', text: 'bom dia' });

    // formato json do WuzAPI: { type, event, base64 }
    const r1 = await app.inject({ method: 'POST', url: `/webhook/sombra?key=${SECRET}`, payload: { type: 'Message', event: foto, base64: 'Rk9UTw==' } });
    expect(r1.json()).toEqual({ ok: true, result: 'recorded' });
    // formato form: jsonData
    const r2 = await app.inject({
      method: 'POST',
      url: `/webhook/sombra?key=${SECRET}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ jsonData: JSON.stringify({ type: 'Message', event: texto }) }).toString(),
    });
    expect(r2.json()).toEqual({ ok: true, result: 'recorded' });
    // outros eventos são ignorados
    const r3 = await app.inject({ method: 'POST', url: `/webhook/sombra?key=${SECRET}`, payload: { type: 'ReadReceipt', event: {} } });
    expect(r3.json()).toEqual({ ok: true, result: 'ignored' });
    expect(w.wa.sent).toHaveLength(0);

    // pela AvisaAPI só chega o texto (a foto "se perde")
    await app.inject({ method: 'POST', url: `/webhook/avisa/${w.connectionId}?key=${SECRET}`, payload: { jsonData: JSON.stringify(texto) } });
    await w.runtime.idle();

    const rows = await w.sql`select source, msg_id, msg_type, has_media from gateway_sombra order by source, msg_id`;
    expect(rows.map((r) => `${r.source}:${r.msg_id}:${r.msg_type}:${r.has_media}`)).toEqual([
      'avisa:S2:text:false',
      'wuzapi:S1:image:true',
      'wuzapi:S2:text:false',
    ]);
  });
});
