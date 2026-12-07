import { afterEach, describe, expect, it } from 'vitest';
import { world, type World } from './helpers.js';
import { parseCommand } from '../src/modules/splinter/rules.js';
import { cut, parseStart } from '../src/modules/splinter/gestao.js';
import { splinterJobs } from '../src/modules/splinter/jobs.js';

const ANA = '5511911111111';
const BRUNO = '5511922222222';
const NOVO = '5511933333333';
const ADMIN = '5511900000001';
const jid = (p: string) => `${p}@s.whatsapp.net`;

let w: World;
afterEach(async () => {
  await w?.sql.end();
});

const runStart = async () =>
  splinterJobs.find((j) => j.name === 'inicio-competicao')!.run(w.runtime.context((await w.runtime.activeBots())[0]!));
const ranking = async (cid = w.challengeId) =>
  (await w.sql<{ phone: string }[]>`select phone from splinter_participants where challenge_id = ${cid} and active order by phone`).map((r) => r.phone);

describe('comandos', () => {
  it('reconhece os comandos novos, com e sem acento, e o erro de digitação', () => {
    expect(parseCommand('#inscrever @5511933333333')).toEqual({ type: 'inscrever', name: '' });
    expect(parseCommand('#inscrever @5511933333333 Carlos Silva')).toEqual({ type: 'inscrever', name: 'Carlos Silva' });
    expect(parseCommand('#remover @5511933333333')).toEqual({ type: 'remover' });
    expect(parseCommand('#removerconfirmado Ana / festa')).toBeNull();
    expect(parseCommand('#iniciarcompeticao 10/12 30')).toEqual({ type: 'iniciar', args: '10/12 30' });
    expect(parseCommand('#inicarcompeticao 10/12 30')).toEqual({ type: 'iniciar', args: '10/12 30' });
    expect(parseCommand('#iniciar competição 10/12 30')).toEqual({ type: 'iniciar', args: '10/12 30' });
    expect(parseCommand('#reiniciar')).toEqual({ type: 'reiniciar' });
    expect(parseCommand('#prorrogar 7 dias')).toEqual({ type: 'prorrogar', days: 7 });
    expect(parseCommand('#facão 10')).toEqual({ type: 'facao', keep: 10 });
    expect(parseCommand('#facao 10')).toEqual({ type: 'facao', keep: 10 });
  });

  it('lê data e dias do #iniciarcompeticao', () => {
    expect(parseStart('10/12 30', '2026-12-06')).toEqual({ start: '2026-12-10', days: 30 });
    expect(parseStart('10/12/2026 30 dias', '2026-12-06')).toEqual({ start: '2026-12-10', days: 30 });
    expect(parseStart('05/01 15', '2026-12-06')).toEqual({ start: '2027-01-05', days: 15 });
    expect(parseStart('hoje 7', '2026-12-06')).toEqual({ start: '2026-12-06', days: 7 });
    expect(parseStart('amanhã 7', '2026-12-06')).toEqual({ start: '2026-12-07', days: 7 });
    expect(parseStart('01/12/2026 7', '2026-12-06')).toContain('já passou');
    expect(parseStart('31/02 7', '2026-12-06')).toContain('não existe');
    expect(parseStart('10/12', '2026-12-06')).toBe('');
  });

  it('#facão: empate com o último que fica não elimina', () => {
    const s = [{ points: 5 }, { points: 3 }, { points: 3 }, { points: 1 }];
    expect(cut(s, 2)).toEqual({ stay: s.slice(0, 3), out: s.slice(3) });
    expect(cut(s, 3).out).toHaveLength(1);
    expect(cut(s, 10).out).toHaveLength(0);
  });
});

describe('#inscrever @pessoa e #remover @pessoa', () => {
  it('só admin; inscreve marcando, remove mantendo o histórico e volta com #inscrever', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ phone: ANA, at: '2026-11-09T10:00:00Z', text: `#inscrever @${NOVO}`, mentions: [jid(NOVO)] });
    expect(w.wa.last()).toContain('Só os admins');

    await w.send({ phone: ADMIN, at: '2026-11-09T10:01:00Z', text: `#inscrever @${NOVO} Carlos`, mentions: [jid(NOVO)] });
    expect(w.wa.last()).toContain('*Carlos*');
    expect(await ranking()).toContain(NOVO);

    await w.send({ id: 'A1', phone: ANA, at: '2026-11-09T10:05:00Z', image: { sha: 'a1', caption: '#agua' } });
    await w.send({ phone: ADMIN, at: '2026-11-09T10:10:00Z', text: `#remover @${ANA} @${NOVO}`, mentions: [jid(ANA), jid(NOVO)] });
    expect(w.wa.last()).toContain('*Ana*, *Carlos* saíram');
    expect(await ranking()).toEqual([ADMIN, BRUNO]);
    const [ana] = await w.sql`select saida from splinter_participants where phone = ${ANA}`;
    expect(ana!.saida).toBe('removido');

    await w.send({ phone: ADMIN, at: '2026-11-09T10:11:00Z', text: `#remover @${ANA}`, mentions: [jid(ANA)] });
    expect(w.wa.last()).toContain('Não estava na competição: Ana');

    // volta com os pontos de antes
    await w.send({ phone: ADMIN, at: '2026-11-09T10:12:00Z', text: `#inscrever @${ANA}`, mentions: [jid(ANA)] });
    expect(w.wa.last()).toContain('*Ana*');
    await w.send({ phone: ANA, at: '2026-11-09T10:13:00Z', text: '#ranking' });
    expect(w.wa.last()).toMatch(/Ana.*1/);

    await w.send({ phone: ADMIN, at: '2026-11-09T10:14:00Z', text: `#inscrever @${ANA}`, mentions: [jid(ANA)] });
    expect(w.wa.last()).toContain('Já estava inscrito(a): Ana');
  });
});

describe('#prorrogar', () => {
  it('estica a data de fim', async () => {
    w = await world();
    await w.send({ phone: ADMIN, at: '2026-11-09T10:00:00Z', text: '#prorrogar 5' });
    expect(w.wa.last()).toContain('agora vai até *05/12/2026*');
    const [ch] = await w.sql`select ends_on from splinter_challenges where id = ${w.challengeId}`;
    expect(ch!.ends_on).toBe('2026-12-05');
    await w.send({ phone: ADMIN, at: '2026-11-09T10:01:00Z', text: '#prorrogar' });
    expect(w.wa.last()).toContain('Use: *#prorrogar');
  });
});

describe('#iniciarcompeticao', () => {
  it('não sobrepõe a atual; marca a nova, que começa sozinha no dia trazendo os inscritos', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ phone: ADMIN, at: '2026-11-09T10:00:00Z', text: '#iniciarcompeticao 20/11 10' });
    expect(w.wa.last()).toContain('vai até 30/11/2026');

    await w.send({ phone: ADMIN, at: '2026-11-09T10:01:00Z', text: '#inicarcompeticao 05/12 30' });
    expect(w.wa.last()).toContain('Competição marcada');
    expect(w.wa.last()).toContain('05/12/2026 e vai até 03/01/2027');
    await w.send({ phone: ADMIN, at: '2026-11-09T10:02:00Z', text: '#iniciarcompeticao 06/12 30' });
    expect(w.wa.last()).toContain('Competição remarcada');
    expect((await w.sql`select 1 from splinter_challenges where status = 'rascunho'`).length).toBe(1);

    // Ana sai antes; quem saiu com #remover não vai para a próxima
    await w.send({ phone: ADMIN, at: '2026-11-09T10:03:00Z', text: `#remover @${ANA}`, mentions: [jid(ANA)] });

    w.now.value = new Date('2026-12-05T12:00:00Z');
    await runStart();
    expect((await w.sql`select status from splinter_challenges where id = ${w.challengeId}`)[0]!.status).toBe('ativo');

    w.wa.clear();
    w.now.value = new Date('2026-12-06T03:05:00Z'); // 00:05 em São Paulo
    await runStart();
    expect(w.wa.last()).toContain('Começou o Desafio 06/12 a 04/01');
    expect(w.wa.last()).toContain('Inscritos: 2');
    const [novo] = await w.sql`select * from splinter_challenges where status = 'ativo'`;
    expect(novo!.id).not.toBe(w.challengeId);
    expect((await w.sql`select status from splinter_challenges where id = ${w.challengeId}`)[0]!.status).toBe('encerrado');
    expect(await ranking(novo!.id)).toEqual([ADMIN, BRUNO]);
    expect((await w.sql`select hashtag from splinter_rules where challenge_id = ${novo!.id}`).length).toBe(5);

    // pontuação começa do zero e a foto vale
    await w.send({ id: 'N1', phone: BRUNO, at: '2026-12-06T12:00:00Z', image: { sha: 'n1', caption: '#agua' } });
    const [pts] = await w.sql`select coalesce(sum(points),0)::float8 as p from splinter_checkins where challenge_id = ${novo!.id} and status = 'valido'`;
    expect(pts!.p).toBe(1);

    w.wa.clear();
    await runStart();
    expect(w.wa.sent).toHaveLength(0);
  });

  it('com "hoje" começa na hora, mesmo num grupo sem competição', async () => {
    w = await world();
    await w.sql`delete from splinter_challenges`;
    await w.send({ phone: ANA, at: '2026-11-09T12:00:00Z', text: '#iniciarcompeticao hoje 7' });
    expect(w.wa.last()).toContain('Só os admins');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:00:00Z', text: '#iniciarcompeticao hoje 7' });
    expect(w.wa.last()).toContain('Começou o Desafio 09/11 a 15/11');
    expect(w.wa.last()).toContain('#treino');
    const [ch] = await w.sql`select * from splinter_challenges where status = 'ativo'`;
    expect(ch!.ends_on).toBe('2026-11-15');
  });
});

describe('#facão', () => {
  it('mostra quem sai, pede #sim do mesmo admin e tira só a lista mostrada', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ id: 'F1', phone: ANA, at: '2026-11-09T10:00:00Z', image: { sha: 'f1', caption: '#agua' } });
    await w.send({ id: 'F2', phone: ANA, at: '2026-11-09T10:01:00Z', image: { sha: 'f2', caption: '#treino' } });
    await w.send({ id: 'F3', phone: BRUNO, at: '2026-11-09T10:02:00Z', image: { sha: 'f3', caption: '#agua' } });

    await w.send({ phone: ADMIN, at: '2026-11-09T12:00:00Z', text: '#facão 1' });
    expect(w.wa.last()).toContain('Saem (2)');
    expect(w.wa.last()).toContain('• Bruno - 1 pts');
    expect(await ranking()).toHaveLength(3);

    await w.send({ phone: ANA, at: '2026-11-09T12:00:10Z', text: '#sim' });
    expect(w.wa.last()).toContain('Só o admin que mandou o #facão');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:00:20Z', text: '#sim' });
    expect(w.wa.last()).toContain('Facão aplicado');
    expect(await ranking()).toEqual([ANA]);
    const saida = await w.sql`select saida from splinter_participants where not active`;
    expect(saida.map((r) => r.saida)).toEqual(['facao', 'facao']);
  });

  it('#não cancela; empate não elimina', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ id: 'G1', phone: ANA, at: '2026-11-09T10:00:00Z', image: { sha: 'g1', caption: '#agua' } });
    await w.send({ id: 'G2', phone: BRUNO, at: '2026-11-09T10:02:00Z', image: { sha: 'g2', caption: '#agua' } });
    await w.send({ phone: ADMIN, at: '2026-11-09T12:00:00Z', text: '#facao 1' });
    expect(w.wa.last()).toContain('2 ficam porque há empate');
    expect(w.wa.last()).toContain('Saem (1)');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:00:20Z', text: '#não' });
    expect(w.wa.last()).toContain('Facão cancelado');
    expect(await ranking()).toHaveLength(3);
  });
});

describe('competição aberta x competição de verdade', () => {
  it('#ficargostoso não inscreve na competição de verdade e ninguém da aberta passa para ela', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ phone: NOVO, at: '2026-11-09T10:00:00Z', text: '#ficargostoso' });
    expect(w.wa.last()).toContain('fale com um dos admins');
    expect(await ranking()).not.toContain(NOVO);

    // grupo só com a competição aberta, gente entrando sozinha
    await w.sql`delete from splinter_challenges`;
    await w.send({ phone: ADMIN, at: '2026-11-09T10:01:00Z', text: '#monitorartreinos' });
    await w.send({ phone: NOVO, at: '2026-11-09T10:02:00Z', text: '#ficargostoso' });
    await w.send({ phone: ADMIN, at: '2026-11-09T10:03:00Z', text: '#iniciarcompeticao 15/11 10' });
    expect(w.wa.last()).toContain('NÃO passa para esta');

    // inscrição feita antes do dia vai para a competição marcada, não para a aberta
    await w.send({ phone: ADMIN, at: '2026-11-09T10:04:00Z', text: `#inscrever @${ANA}`, mentions: [jid(ANA)] });
    const [marcada] = await w.sql`select id from splinter_challenges where status = 'rascunho'`;
    expect(await ranking(marcada!.id)).toEqual([ANA]);

    w.now.value = new Date('2026-11-15T12:00:00Z');
    await runStart();
    expect(w.wa.last()).toContain('Inscritos: 1');
    expect(await ranking(marcada!.id)).toEqual([ANA]);
    // o monitoramento continua rodando junto; quem está nele segue só nele
    expect((await w.sql`select status from splinter_challenges where open_mode`)[0]!.status).toBe('ativo');
    await w.send({ phone: NOVO, at: '2026-11-15T12:01:00Z', text: '#ficargostoso' });
    expect(w.wa.last()).toContain('já está na competição');
    expect(await ranking(marcada!.id)).toEqual([ANA]);
  });
});

describe('monitoramento de treinos e campeonato oficial juntos', () => {
  it('a mesma foto conta nos dois; #ranking mostra os dois; #aprovar vale nos dois', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ phone: ADMIN, at: '2026-11-09T09:00:00Z', text: '#monitorartreinos' });
    const [open] = await w.sql`select id from splinter_challenges where open_mode`;
    await w.sql`update splinter_challenges set require_location = false, confirm_valid = true`;
    await w.send({ phone: ANA, at: '2026-11-09T09:01:00Z', text: '#ficargostoso' });
    await w.send({ phone: NOVO, name: 'Carlos', at: '2026-11-09T09:02:00Z', text: '#ficargostoso' });

    w.wa.clear();
    await w.send({ id: 'J1', phone: ANA, at: '2026-11-09T10:00:00Z', image: { sha: 'j1', caption: '#agua' } });
    await w.send({ id: 'J2', phone: NOVO, at: '2026-11-09T10:01:00Z', image: { sha: 'j2', caption: '#agua' } });
    // Bruno está só no oficial
    await w.send({ id: 'J3', phone: BRUNO, at: '2026-11-09T10:02:00Z', image: { sha: 'j3', caption: '#agua' } });
    expect(w.wa.sent.filter((m) => m.text.includes('não está inscrito'))).toHaveLength(0);
    const per = await w.sql`select challenge_id, count(*)::int as n from splinter_checkins where status = 'valido' group by challenge_id`;
    expect(Object.fromEntries(per.map((r) => [r.challenge_id, r.n]))).toEqual({ [w.challengeId]: 2, [open!.id]: 2 });
    // uma resposta por foto, mesmo valendo nas duas
    expect(w.wa.sent).toHaveLength(3);
    expect(w.wa.sent.filter((m) => m.text.includes('Ana'))).toHaveLength(1);

    await w.send({ phone: NOVO, at: '2026-11-09T11:00:00Z', text: '#ranking' });
    const r = w.wa.last();
    expect(r).toContain('Campeonato oficial (vale prêmio): Desafio de Novembro');
    expect(r).toContain('Monitoramento de treinos');
    const [oficial, monit] = r.split('Monitoramento de treinos');
    expect(oficial).not.toContain('Carlos');
    expect(oficial).toContain('Felipe'); // inscrito no oficial aparece mesmo com 0
    expect(monit).toContain('Carlos');
    expect(monit).not.toContain('Bruno');

    // comida em revisão nas duas; #aprovar resolve as duas
    w.ai.visionAnswer = 'VEREDITO: DUVIDA\nMOTIVO: não dá para ver.';
    await w.send({ id: 'J4', phone: ANA, at: '2026-11-09T12:00:00Z', image: { sha: 'j4', caption: '#comida' } });
    expect(w.ai.prompts.filter((p) => p.includes('saudável') || p.includes('SAUDAVEL'))).toHaveLength(1);
    expect((await w.sql`select 1 from splinter_checkins where provider_msg_id = 'J4' and status = 'em_revisao'`).length).toBe(2);
    await w.send({ phone: ADMIN, at: '2026-11-09T12:05:00Z', text: '#pendentes' });
    expect(w.wa.last()).toContain('(1)');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:06:00Z', text: '#aprovar', quoted: { id: 'J4', participant: jid(ANA) } });
    expect(w.wa.last()).toContain('aprovado');
    expect((await w.sql`select 1 from splinter_checkins where provider_msg_id = 'J4' and status = 'valido'`).length).toBe(2);
  });
});

describe('#ranking só com o monitoramento ligado', () => {
  it('mostra que não há campeonato oficial, ou o marcado com os inscritos', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.sql`delete from splinter_challenges`;
    await w.send({ phone: ADMIN, at: '2026-11-09T09:00:00Z', text: '#monitorartreinos' });
    await w.send({ phone: ADMIN, at: '2026-11-09T09:01:00Z', text: '#ranking' });
    expect(w.wa.last()).toContain('Campeonato oficial (vale prêmio)*\nNenhum rolando agora');
    expect(w.wa.last()).toContain('Monitoramento de treinos');
    expect(w.wa.last()).toContain('Ninguém pontuou ainda');

    await w.send({ phone: ADMIN, at: '2026-11-09T09:02:00Z', text: '#iniciarcompeticao 15/11 10' });
    await w.send({ phone: ADMIN, at: '2026-11-09T09:03:00Z', text: `#inscrever @${ANA}`, mentions: [jid(ANA)] });
    await w.send({ phone: ADMIN, at: '2026-11-09T09:04:00Z', text: '#ranking' });
    expect(w.wa.last()).toContain('Campeonato oficial (vale prêmio): Desafio 15/11 a 24/11');
    expect(w.wa.last()).toMatch(/1\. .+ - 0 pts/);
    expect(w.wa.last()).toContain('Começa em 15/11/2026');

    // limite semanal mandado antes do início vale também no campeonato marcado
    await w.send({ phone: ADMIN, at: '2026-11-09T09:05:00Z', text: '#ativar treino 5' });
    const lim = await w.sql`select r.max_per_week from splinter_rules r join splinter_challenges c on c.id = r.challenge_id where r.hashtag = '#treino' order by c.open_mode`;
    expect(lim.map((x) => x.max_per_week)).toEqual([5, 5]);
  });
});
