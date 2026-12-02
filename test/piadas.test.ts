import { afterEach, describe, expect, it } from 'vitest';
import { world, type World } from './helpers.js';
import { PIADAS_RESERVA, chave, piadaReserva } from '../src/features/piadas/index.js';

const ANA = '5511911111111';

let w: World;
afterEach(async () => {
  await w?.sql.end();
});

describe('#piadas', () => {
  it('conta a piada da IA com o tema e manda as já contadas para não repetir', async () => {
    w = await world();
    w.ai.textAnswer = 'Por que o goleiro levou a bola para a escola?\n- Para **defender** o trabalho!';
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:00:00Z', text: '#Piadas de futebol' });
    expect(w.wa.last()).toContain('*defender*');
    expect(w.wa.last()).toContain('Tum dum tss');
    expect(w.ai.prompts.at(-1)).toContain('Tema pedido: "futebol"');
    expect(w.ai.prompts.at(-1)).not.toContain('já foram contadas');

    w.ai.textAnswer = 'Qual é o queijo que mais sofre?\n- O ralado.';
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:05:00Z', text: '#piada' });
    expect(w.wa.last()).toContain('O ralado');
    expect(w.ai.prompts.at(-1)).toContain('Tema livre');
    expect(w.ai.prompts.at(-1)).toContain('já foram contadas');
    expect(w.ai.prompts.at(-1)).toContain('goleiro levou a bola');
  });

  it('se a IA repete ou falha, usa uma piada pronta que não saiu', async () => {
    w = await world();
    w.ai.textAnswer = 'Qual é o queijo que mais sofre?\n- O ralado.';
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:00:00Z', text: '#piadas' });
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:01:00Z', text: '#piadas' });
    expect(w.wa.last()).not.toContain('O ralado');
    expect(PIADAS_RESERVA.some((p) => w.wa.last().includes(p))).toBe(true);

    w.ai.textAnswer = '';
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:02:00Z', text: '!piadas' });
    expect(PIADAS_RESERVA.some((p) => w.wa.last().includes(p))).toBe(true);
  });

  it('guarda só as últimas 30 e a reserva evita as que já saíram', async () => {
    w = await world();
    for (let i = 0; i < 33; i++) {
      w.ai.textAnswer = `Piada número ${i}`;
      await w.send({ phone: ANA, name: 'Ana', at: `2026-11-09T12:${String(i).padStart(2, '0')}:00Z`, text: '#piadas' });
    }
    const [{ n }] = await w.sql<{ n: number }[]>`select count(*)::int as n from jokes_told`;
    expect(n).toBe(30);

    const ja = new Set(PIADAS_RESERVA.slice(1).map(chave));
    expect(piadaReserva(ja)).toBe(PIADAS_RESERVA[0]);
  });

  it('não confunde com outras palavras', async () => {
    w = await world();
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:00:00Z', text: '#piadista' });
    expect(w.wa.sent.some((s) => s.text.includes('Tum dum tss'))).toBe(false);
  });
});
