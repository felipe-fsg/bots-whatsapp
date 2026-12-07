import { afterEach, describe, expect, it } from 'vitest';
import { world, type World } from './helpers.js';

const ANA = '5511911111111';
const ADMIN = '5511900000001';

let w: World;
afterEach(async () => {
  await w?.sql.end();
});

const valid = async (category: string, cid = w.challengeId) =>
  (await w.sql`select count(*)::int as n from splinter_checkins where challenge_id = ${cid} and category = ${category} and status = 'valido'`)[0]!.n;

describe('limite semanal por atividade (#ativar treino 5)', () => {
  it('sem número, treino vale todos os dias (não há mais limite fixo de 5)', async () => {
    w = await world({ challenge: { require_location: false } });
    for (let d = 9; d <= 15; d++) {
      await w.send({ id: `T${d}`, phone: ANA, at: `2026-11-${String(d).padStart(2, "0")}T12:00:00Z`, image: { sha: `t${d}`, caption: '#treino' } });
    }
    expect(await valid('Treino')).toBe(7);
  });

  it('#ativar cardio 2 limita a 2 por semana (segunda a domingo); água continua todo dia', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ phone: ANA, at: '2026-11-09T09:00:00Z', text: '#ativar cardio 2' });
    expect(w.wa.last()).toContain('Só os admins');
    await w.send({ phone: ADMIN, at: '2026-11-09T09:00:00Z', text: '#ativar cardio 2' });
    expect(w.wa.last()).toContain('Cardio: 2 dias por semana');
    expect(w.wa.last()).not.toContain('Já estava');

    // segunda 09/11 a domingo 15/11
    for (const [i, day] of ['09', '10', '11', '12', '13', '14', '15'].entries()) {
      await w.send({ id: `C${i}`, phone: ANA, at: `2026-11-${day}T12:00:00Z`, image: { sha: `c${i}`, caption: '#cardio' } });
      await w.send({ id: `A${i}`, phone: ANA, at: `2026-11-${day}T12:05:00Z`, image: { sha: `a${i}`, caption: '#agua' } });
    }
    expect(await valid('Cardio')).toBe(2);
    expect(await valid('Hidratação')).toBe(7);
    const [r] = await w.sql`select reason from splinter_checkins where provider_msg_id = 'C2'`;
    expect(r!.reason).toBe('Limite semanal atingido');

    // nova semana: volta a valer
    await w.send({ id: 'C9', phone: ANA, at: '2026-11-16T12:00:00Z', image: { sha: 'c9', caption: '#cardio' } });
    expect(await valid('Cardio')).toBe(3);

    await w.send({ phone: ADMIN, at: '2026-11-16T13:00:00Z', text: '#atividades' });
    expect(w.wa.last()).toContain('#cardio - Cardio (2 dias por semana)');
    expect(w.wa.last()).toContain('#treino - Treino\n'); // sem número: todos os dias
    await w.send({ phone: ADMIN, at: '2026-11-16T13:00:00Z', text: '#regras' });
    expect(w.wa.last()).toContain('(2 dias por semana)');

    // #ativar sem número volta para os 7 dias
    await w.send({ phone: ADMIN, at: '2026-11-16T13:01:00Z', text: '#ativar cardio' });
    expect(w.wa.last()).toContain('Cardio: todos os dias');
    await w.send({ id: 'C10', phone: ANA, at: '2026-11-17T12:00:00Z', image: { sha: 'c10', caption: '#cardio' } });
    await w.send({ id: 'C11', phone: ANA, at: '2026-11-18T12:00:00Z', image: { sha: 'c11', caption: '#cardio' } });
    expect(await valid('Cardio')).toBe(5);
  });

  it('o limite vale também no monitoramento de treinos rodando junto', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ phone: ADMIN, at: '2026-11-09T09:00:00Z', text: '#monitorartreinos' });
    await w.send({ phone: ADMIN, at: '2026-11-09T09:01:00Z', text: '#ativar treino 3 cardio 4' });
    expect(w.wa.last()).toContain('Treino: 3 dias por semana; Cardio: 4 dias por semana');
    const rows = await w.sql`select r.hashtag, r.max_per_week from splinter_rules r join splinter_challenges c on c.id = r.challenge_id
      where c.open_mode and r.hashtag in ('#treino', '#cardio') order by r.hashtag`;
    expect(rows.map((x) => [x.hashtag, x.max_per_week])).toEqual([['#cardio', 4], ['#treino', 3]]);
  });
});
