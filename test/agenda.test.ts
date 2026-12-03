import { afterEach, describe, expect, it } from 'vitest';
import { world, type World } from './helpers.js';
import { matchEvent, parseExplicit, parseWhen } from '../src/features/agenda/parse.js';
import { agenda } from '../src/features/agenda/index.js';

const ANA = '5511911111111';
const BRUNO = '5511922222222';
const ADMIN = '5511900000001';
const NAO_INSCRITO = '5511955555555';

let w: World;
afterEach(async () => {
  await w?.sql.end();
});

describe('leitura de datas e nomes', () => {
  it('entende o formato direto e acha o evento pelo nome', () => {
    expect(parseWhen('15/11 19h', '2026-11-09')).toEqual({ date: '2026-11-15', time: '19:00' });
    expect(parseWhen('05/01 às 8:30', '2026-11-09')).toEqual({ date: '2027-01-05', time: '08:30' });
    expect(parseExplicit('Trilha da Pedra Grande | 15/11 7h | Atibaia', '2026-11-09')).toMatchObject({ title: 'Trilha da Pedra Grande', place: 'Atibaia' });
    // barra separa, menos a barra da data
    expect(parseExplicit('Paraty / 30/01/2027 8h / Paraty / 20 vagas', '2026-11-09')).toEqual({ title: 'Paraty', date: '2027-01-30', time: '08:00', place: 'Paraty', organizer: null, capacity: 20 });
    expect(parseExplicit('Paraty/30/01 / Centro', '2026-11-09')).toMatchObject({ title: 'Paraty', date: '2027-01-30', place: 'Centro' });
    const evs = [{ title: 'Trilha da Pedra Grande' }, { title: 'Churrasco' }];
    expect(matchEvent(evs, '"trilha"')).toEqual(evs[0]);
    expect(matchEvent(evs, 'trilha')).toEqual(evs[0]);
    expect(matchEvent(evs, 'CHURRÁSCO')).toEqual(evs[1]);
    expect(matchEvent([evs[1]!], '')).toEqual(evs[1]);
  });
});

describe('agenda do grupo', () => {
  it('admin agenda a sugestão, pessoas confirmam, evento passado some', async () => {
    w = await world({ challenge: { status: 'encerrado' } }); // agenda funciona sem desafio rolando
    await w.send({ id: 'SUG', phone: BRUNO, name: 'Bruno', at: '2026-11-09T12:00:00Z', text: 'Bora fazer uma trilha sábado de manhã na Pedra Grande?' });

    // só admin agenda
    await w.send({ phone: ANA, at: '2026-11-09T12:01:00Z', text: '#agendar', quoted: { id: 'SUG', participant: `${BRUNO}@s.whatsapp.net`, text: 'Bora fazer uma trilha sábado de manhã na Pedra Grande?' } });
    expect(w.wa.last()).toContain('Só os admins');

    w.ai.textAnswer = '{"title": "Trilha da Pedra Grande", "date": "2026-11-14", "time": "07:00", "place": "Pedra Grande, Atibaia", "organizer": null}';
    await w.send({ phone: ADMIN, at: '2026-11-09T12:02:00Z', text: '#agendar', quoted: { id: 'SUG', participant: `${BRUNO}@s.whatsapp.net`, text: 'Bora fazer uma trilha sábado de manhã na Pedra Grande?' } });
    expect(w.ai.prompts.at(-1)).toContain('Hoje é segunda-feira, 2026-11-09');
    expect(w.wa.last()).toBe('📅 Evento agendado: *Trilha da Pedra Grande*\n🗓️ sáb, 14/11 às 07:00\n📍 Pedra Grande, Atibaia\n🙋 Organização: Bruno\n🎟️ Vagas: indefinido (para pôr limite: #vagas nome do evento / 20)\n\nQuem vai, mande: #comparecer Trilha da Pedra Grande');

    // agendar de novo a mesma sugestão não duplica
    await w.send({ phone: ADMIN, at: '2026-11-09T12:03:00Z', text: '#agendar', quoted: { id: 'SUG', participant: `${BRUNO}@s.whatsapp.net`, text: 'x' } });
    expect(w.wa.last()).toContain('já está na agenda');

    // formato direto, sem IA
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T12:04:00Z', text: '#agendar Churrasco | 20/11 19h | Casa do Erick' });
    expect(w.wa.last()).toContain('*Churrasco*\n🗓️ sex, 20/11 às 19:00\n📍 Casa do Erick\n🙋 Organização: Felipe');

    // qualquer pessoa do grupo confirma, mesmo fora do desafio
    await w.send({ phone: NAO_INSCRITO, name: 'Carla', at: '2026-11-09T13:00:00Z', text: '#comparecer "trilha"' });
    expect(w.wa.last()).toBe('✅ Carla confirmou presença em *Trilha da Pedra Grande* (sáb, 14/11 às 07:00). Já são 1 confirmados.');
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T13:01:00Z', text: '#comparecer Trilha da Pedra Grande' });
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T13:02:00Z', text: '#comparecer churrasco' });
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T13:03:00Z', text: '#comparecer festa' });
    expect(w.wa.last()).toContain('Não achei esse evento');

    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T13:05:00Z', text: '#agenda' });
    expect(w.wa.last()).toBe(
      '📅 *Agenda do grupo*\n\n1. *Trilha da Pedra Grande* - sáb, 14/11 às 07:00\n   📍 Pedra Grande, Atibaia · 🙋 Bruno\n   🎟️ Vagas: indefinido\n   ✅ Confirmados (2):\n      • Carla\n      • Ana\n\n2. *Churrasco* - sex, 20/11 às 19:00\n   📍 Casa do Erick · 🙋 Felipe\n   🎟️ Vagas: indefinido\n   ✅ Confirmados (1):\n      • Ana\n\nPara ir: #comparecer nome do evento',
    );

    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T13:06:00Z', text: '#desistir churrasco' });
    expect(w.wa.last()).toContain('Ana saiu da lista de *Churrasco*');

    // no dia 15 a trilha (dia 14) já saiu da lista
    w.now.value = new Date('2026-11-15T12:00:00Z');
    await agenda.jobs![0]!.run(w.runtime.context((await w.runtime.activeBots())[0]!));
    await w.send({ phone: BRUNO, at: '2026-11-15T12:00:00Z', text: '#agenda' });
    expect(w.wa.last()).not.toContain('Trilha');
    expect(w.wa.last()).toContain('Churrasco');
    const [st] = await w.sql`select status from events where title = 'Trilha da Pedra Grande'`;
    expect(st?.status).toBe('passado');
  });
});

describe('detalhes e remoção de confirmados', () => {
  it('#detalhar mostra e grava detalhes; admin tira quem confirmou e não vai', async () => {
    w = await world({ challenge: { status: 'encerrado' } });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T12:00:00Z', text: '#agendar Churrasco | 20/11 19h | Casa do Erick' });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T12:01:00Z', text: '#agendar Trilha/21/11 7h' });

    await w.send({ phone: ANA, at: '2026-11-09T12:02:00Z', text: '#detalhar churrasco' });
    expect(w.wa.last()).toContain('ainda não tem detalhes');

    // só admin/organizador grava
    await w.send({ phone: ANA, at: '2026-11-09T12:03:00Z', text: '#detalhar churrasco / leve carne' });
    expect(w.wa.last()).toContain('Só os admins ou quem organiza');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:04:00Z', text: '#Detalhar Churrasco\nCada um leva sua bebida.\nPix da carne: R$ 30' });
    expect(w.wa.last()).toBe('📝 Detalhes de *Churrasco* salvos. Para ver: #detalhar Churrasco');

    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T13:00:00Z', text: '#comparecer churrasco' });
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T13:01:00Z', text: '#comparecer churrasco' });
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T13:02:00Z', text: '#comparecer trilha' });
    await w.send({ phone: NAO_INSCRITO, name: 'Carla', at: '2026-11-09T13:03:00Z', text: '#detalhar churrasco' });
    expect(w.wa.last()).toBe(
      '📅 *Churrasco*\n🗓️ sex, 20/11 às 19:00\n📍 Casa do Erick\n🙋 Organização: Felipe\n\n📝 *Detalhes*\nCada um leva sua bebida.\nPix da carne: R$ 30\n\n🎟️ Vagas: indefinido\n✅ Confirmados (2):\n   • Ana\n   • Bruno\n\nPara ir: #comparecer Churrasco',
    );
    await w.send({ phone: NAO_INSCRITO, at: '2026-11-09T13:04:00Z', text: '#agenda' });
    expect(w.wa.last()).toContain('      • Bruno\n   ℹ️ Detalhes: #detalhar Churrasco\n\n2. *Trilha*');

    // remover: só admin; pessoa em dois eventos pede qual; nome parcial funciona
    await w.send({ phone: ANA, at: '2026-11-09T14:00:00Z', text: '#removerconfirmado Bruno | churrasco' });
    expect(w.wa.last()).toContain('Só os admins ou quem organiza');
    await w.send({ phone: ADMIN, at: '2026-11-09T14:01:00Z', text: '#removerconfirmado bruno' });
    expect(w.wa.last()).toContain('Bruno está em mais de um evento: Churrasco, Trilha');
    await w.send({ phone: ADMIN, at: '2026-11-09T14:02:00Z', text: '#removerconfirmado Bru | churrasco' });
    expect(w.wa.last()).toBe('👋 Bruno saiu da lista de *Churrasco*. Agora são 1 confirmados.');
    // barra, traço ou sem separador também valem
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T14:02:10Z', text: '#comparecer churrasco' });
    await w.send({ phone: ADMIN, at: '2026-11-09T14:02:20Z', text: '#removerconfirmado Felipe / Churrasco' });
    expect(w.wa.last()).toContain('saiu da lista de *Churrasco*');
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T14:02:30Z', text: '#comparecer churrasco' });
    await w.send({ phone: ADMIN, at: '2026-11-09T14:02:40Z', text: '#removerconfirmado Felipe - churrasco' });
    expect(w.wa.last()).toContain('saiu da lista de *Churrasco*');
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T14:02:50Z', text: '#comparecer churrasco' });
    await w.send({ phone: ADMIN, at: '2026-11-09T14:02:55Z', text: '#removerconfirmado Felipe churrasco' });
    expect(w.wa.last()).toContain('saiu da lista de *Churrasco*');
    await w.send({ phone: ADMIN, at: '2026-11-09T14:03:00Z', text: '#removerconfirmado Zé | churrasco' });
    expect(w.wa.last()).toContain('Não achei Zé na lista de confirmados de *Churrasco*');

    // respondendo à mensagem da pessoa
    await w.send({ phone: ADMIN, at: '2026-11-09T14:04:00Z', text: '#removerconfirmado churrasco', quoted: { id: 'X', participant: `${ANA}@s.whatsapp.net`, text: 'vou sim' } });
    expect(w.wa.last()).toBe('👋 Ana saiu da lista de *Churrasco*. Agora são 0 confirmados.');
    // marcando com @
    await w.send({ phone: ADMIN, at: '2026-11-09T14:05:00Z', text: `#removerconfirmado @${BRUNO}`, mentions: [`${BRUNO}@s.whatsapp.net`] });
    expect(w.wa.last()).toBe('👋 Bruno saiu da lista de *Trilha*. Agora são 0 confirmados.');

    await w.send({ phone: ADMIN, at: '2026-11-09T14:05:30Z', text: '#detalhar trilha / Saída 6h da praça' });
    expect(w.wa.last()).toContain('Detalhes de *Trilha* salvos');
    await w.send({ phone: ADMIN, at: '2026-11-09T14:06:00Z', text: '#detalhar churrasco | apagar' });
    expect(w.wa.last()).toContain('apagados');
  });
});

describe('vagas e lista de espera', () => {
  it('limite ao agendar, lista de espera, promoção ao desistir e #vagas para editar', async () => {
    w = await world({ challenge: { status: 'encerrado' } });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T12:00:00Z', text: '#agendar Paraty / 30/11 / Paraty / 2 vagas' });
    expect(w.wa.last()).toContain('🎟️ Vagas: 2');
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:01:00Z', text: '#comparecer paraty' });
    expect(w.wa.last()).toContain('Já são 1 confirmados. Restam 1 de 2 vagas.');
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T12:02:00Z', text: '#comparecer paraty' });
    await w.send({ phone: NAO_INSCRITO, name: 'Carla', at: '2026-11-09T12:03:00Z', text: '#comparecer paraty' });
    expect(w.wa.last()).toContain('Carla entrou na *lista de espera*, posição 1');
    await w.send({ phone: NAO_INSCRITO, name: 'Carla', at: '2026-11-09T12:03:30Z', text: '#comparecer paraty' });
    expect(w.wa.last()).toContain('já está na lista de espera de *Paraty* (posição 1)');
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T12:04:00Z', text: '#comparecer paraty' });
    await w.send({ phone: ANA, at: '2026-11-09T12:05:00Z', text: '#agenda' });
    expect(w.wa.last()).toContain('   🎟️ Vagas: *esgotadas* (2)\n   ✅ Confirmados (2):\n      • Ana\n      • Bruno\n   ⏳ Lista de espera (2):\n      1. Carla\n      2. Felipe');

    // Ana desiste: Carla (1ª da espera) entra
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:06:00Z', text: '#desistir paraty' });
    expect(w.wa.last()).toBe('👋 Ana saiu da lista de *Paraty*.\n🎉 Carla saiu da lista de espera e está confirmado(a) em *Paraty*!');

    // admin remove Bruno: Felipe entra
    await w.send({ phone: ADMIN, at: '2026-11-09T12:07:00Z', text: '#removerconfirmado Bruno / Paraty' });
    expect(w.wa.last()).toContain('Agora são 2 confirmados.\n🎉 Felipe saiu da lista de espera');

    // #vagas: só admin/organizador; aumentar promove; indefinido tira o limite
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:08:00Z', text: '#comparecer paraty' });
    expect(w.wa.last()).toContain('lista de espera');
    await w.send({ phone: BRUNO, at: '2026-11-09T12:09:00Z', text: '#vagas paraty 10' });
    expect(w.wa.last()).toContain('Só os admins');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:10:00Z', text: '#vagas Paraty / 3' });
    expect(w.wa.last()).toBe('🎟️ *Paraty* agora tem 3 vagas.\n🎉 Ana saiu da lista de espera e está confirmado(a) em *Paraty*!');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:11:00Z', text: '#vagas paraty | indefinido' });
    expect(w.wa.last()).toContain('vagas *indefinidas*');
    await w.send({ phone: BRUNO, at: '2026-11-09T12:12:00Z', text: '#vagas paraty' });
    expect(w.wa.last()).toBe('*Paraty*\n🎟️ Vagas: indefinido · ✅ 3 confirmados');
  });
});

describe('agenda no grupo de avisos da comunidade', () => {
  it('#comunidade mostra, admin liga, lembrete vai também para o grupo de avisos com detalhes', async () => {
    w = await world({ challenge: { status: 'encerrado' } });
    let info: any = null;
    Object.assign(w.wa, { communityOf: async () => info });
    w.runtime.invalidate();
    const ctxOf = async () => w.runtime.context((await w.runtime.activeBots())[0]!);
    const job = () => agenda.jobs!.find((j) => j.name === 'lembretes-agenda')!;

    await w.send({ phone: ANA, at: '2026-11-09T12:00:00Z', text: '#comunidade' });
    expect(w.wa.last()).toContain('*não faz parte* de uma Comunidade');
    await w.send({ phone: ANA, at: '2026-11-09T12:01:00Z', text: '#ativarcomunidade' });
    expect(w.wa.last()).toContain('Só');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:02:00Z', text: '#ativarcomunidade' });
    expect(w.wa.last()).toContain('Por isso não liguei');

    info = { parentJid: 'com@g.us', name: 'Turma', groupName: 'Rolês', announceJid: 'avisos@g.us', botIsAdmin: true };
    await w.send({ phone: ADMIN, at: '2026-11-09T12:03:00Z', text: '#Ativar Comunidade' });
    expect(w.wa.last()).toContain('comunidade *Turma*');
    expect(w.wa.last()).toContain('Agenda no grupo de avisos *ligada*');

    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T12:04:00Z', text: '#agendar Churrasco / 12/11 19h / Casa do Erick / 10 vagas' });
    await w.send({ phone: ADMIN, at: '2026-11-09T12:05:00Z', text: '#detalhar churrasco / Cada um leva sua bebida' });
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:06:00Z', text: '#comparecer churrasco' });
    w.wa.clear();

    w.now.value = new Date('2026-11-10T12:00:00Z');
    await job().run(await ctxOf());
    const toGroup = w.wa.sent.filter((m) => m.chat !== 'avisos@g.us');
    const toAnnounce = w.wa.sent.filter((m) => m.chat === 'avisos@g.us');
    expect(toGroup).toHaveLength(1);
    expect(toAnnounce.map((m) => m.text)).toEqual([
      '⏰ *Lembrete da agenda* - Rolês\n\n📌 *Churrasco* faltam *2 dias*! (qui, 12/11 às 19:00)\n   📍 Casa do Erick · 🙋 Felipe\n   🎟️ Vagas restantes: 9 de 10\n   ✅ Confirmados (1):\n      • Ana\n   📝 *Detalhes*\n   Cada um leva sua bebida\n\nPara confirmar presença, mande #comparecer nome do evento no grupo *Rolês*.',
    ]);
    await w.send({ phone: ANA, at: '2026-11-10T13:00:00Z', text: '#comunidade' });
    expect(w.wa.last()).toContain('Último envio: 10/11/2026 ✅');

    // desligado: só no grupo
    await w.send({ phone: ADMIN, at: '2026-11-10T13:01:00Z', text: '#desativarcomunidade' });
    w.wa.clear();
    w.now.value = new Date('2026-11-11T12:00:00Z');
    await job().run(await ctxOf());
    expect(w.wa.sent.filter((m) => m.chat === 'avisos@g.us')).toHaveLength(0);
    expect(w.wa.sent).toHaveLength(1);
  });
});

describe('comandos para todos', () => {
  it('#motivação e ?alimento funcionam sem desafio e para quem não está inscrito', async () => {
    w = await world({ challenge: { status: 'encerrado' } });
    w.ai.textAnswer = 'Carla, meu aluno, o caminho se faz caminhando. 🐀';
    await w.send({ phone: NAO_INSCRITO, name: 'Carla', at: '2026-11-09T12:00:00Z', text: '#motivação' });
    expect(w.ai.prompts.at(-1)).toContain('Carla mandou #motivação');
    expect(w.ai.prompts.at(-1)).toContain('Não há desafio rolando');
    expect(w.wa.last()).toBe('Carla, meu aluno, o caminho se faz caminhando. 🐀');

    w.ai.textAnswer = '✅ Saudável';
    await w.send({ phone: NAO_INSCRITO, at: '2026-11-09T12:01:00Z', text: '?granola' });
    expect(w.wa.last()).toBe('🥗 *granola*\n✅ Saudável');

    await w.send({ phone: NAO_INSCRITO, at: '2026-11-09T12:02:00Z', text: '#ajuda' });
    expect(w.wa.last()).toContain('#motivação');
  });

  it('#motivacao (sem acento) usa os pontos de quem está no desafio', async () => {
    w = await world({ challenge: { require_location: false } });
    await w.send({ phone: ANA, at: '2026-11-09T12:00:00Z', image: { sha: 'm1', caption: '#treino' } });
    await w.send({ phone: ANA, at: '2026-11-09T13:00:00Z', text: '#motivacao' });
    expect(w.ai.prompts.at(-1)).toContain('Ana tem 1 pontos (1º de 3). Check-ins válidos hoje: Treino');
  });
});

describe('lembretes da agenda', () => {
  const ctxOf = async (x: World) => x.runtime.context((await x.runtime.activeBots())[0]!);
  const job = () => agenda.jobs!.find((j) => j.name === 'lembretes-agenda')!;
  const BOT = '5511999990000';

  it('semanal na segunda, diário na semana do evento, marcando todo mundo; admin desliga', async () => {
    w = await world({ challenge: { status: 'encerrado' } });
    w.wa.members = [
      { jid: `${ANA}@s.whatsapp.net`, phone: ANA },
      { jid: `${BRUNO}@s.whatsapp.net`, phone: BRUNO },
      { jid: `${BOT}@s.whatsapp.net`, phone: BOT },
    ];
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    const mentioned: string[][] = [];
    Object.assign(w.wa, {
      sendTextMentions: async (chat: string, text: string, jids: string[]) => {
        mentioned.push(jids);
        w!.wa.sent.push({ chat, text });
      },
    });
    w.runtime.invalidate();
    expect(job().cron).toBe('0 9 * * *');

    // segunda 09/11: sem eventos, nada
    w.now.value = new Date('2026-11-09T12:00:00Z');
    await job().run(await ctxOf(w));
    expect(w.wa.sent).toHaveLength(0);

    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T12:01:00Z', text: '#agendar Churrasco | 20/11 19h | Casa do Erick' });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T12:02:00Z', text: '#agendar Festa de fim de ano | 19/12 21h' });
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T12:03:00Z', text: '#comparecer churrasco' });
    w.wa.clear();

    // segunda 09/11 às 9h (12h UTC): os dois estão a mais de 6 dias -> lembrete semanal
    await job().run(await ctxOf(w));
    expect(w.wa.last()).toBe(
      '⏰ *Lembrete da agenda*\n\n📅 *Próximos eventos*\n\n• *Churrasco* - sex, 20/11 às 19:00\n   📍 Casa do Erick\n   ✅ Confirmados: 1\n\n• *Festa de fim de ano* - sáb, 19/12 às 21:00\n   ✅ Confirmados: 0\n\nQuem vai, mande: #comparecer nome do evento\nVer tudo: #agenda',
    );
    expect(mentioned.at(-1)).toEqual([`${ANA}@s.whatsapp.net`, `${BRUNO}@s.whatsapp.net`]);

    // rodar de novo no mesmo dia não repete
    await job().run(await ctxOf(w));
    expect(w.wa.sent).toHaveLength(1);

    // terça 10/11: churrasco a 10 dias, não é segunda -> nada
    w.now.value = new Date('2026-11-10T12:00:00Z');
    await job().run(await ctxOf(w));
    expect(w.wa.sent).toHaveLength(1);

    // sábado 14/11: churrasco a 6 dias -> diário
    w.now.value = new Date('2026-11-14T12:00:00Z');
    await job().run(await ctxOf(w));
    expect(w.wa.last()).toContain('📌 *Churrasco* faltam *6 dias*! (sex, 20/11 às 19:00)');
    expect(w.wa.last()).not.toContain('Festa');

    // segunda 16/11: churrasco no diário + festa no semanal
    w.now.value = new Date('2026-11-16T12:00:00Z');
    await job().run(await ctxOf(w));
    expect(w.wa.last()).toContain('*Churrasco* faltam *4 dias*');
    expect(w.wa.last()).toContain('📅 *Mais para frente*\n\n• *Festa de fim de ano* - sáb, 19/12 às 21:00');

    w.now.value = new Date('2026-11-19T12:00:00Z');
    await job().run(await ctxOf(w));
    expect(w.wa.last()).toContain('*Churrasco* é *amanhã*!');
    w.now.value = new Date('2026-11-20T12:00:00Z');
    await job().run(await ctxOf(w));
    expect(w.wa.last()).toContain('🔥 *Churrasco* é *HOJE*!');

    // só admin desliga
    await w.send({ phone: ANA, at: '2026-11-20T13:00:00Z', text: '#desativarlembretes' });
    expect(w.wa.last()).toContain('Só os admins');
    await w.send({ phone: ADMIN, at: '2026-11-20T13:01:00Z', text: '#desativar lembretes' });
    expect(w.wa.last()).toContain('Lembretes da agenda desligados');
    await w.send({ phone: ANA, at: '2026-11-20T13:02:00Z', text: '#lembretes' });
    expect(w.wa.last()).toContain('*desligados*');
    const n = w.wa.sent.length;
    w.now.value = new Date('2026-12-14T12:00:00Z');
    await job().run(await ctxOf(w));
    expect(w.wa.sent).toHaveLength(n);

    await w.send({ phone: ADMIN, at: '2026-12-14T13:00:00Z', text: '#AtivarLembretes' });
    expect(w.wa.last()).toContain('Lembretes da agenda ligados');
    w.now.value = new Date('2026-12-15T12:00:00Z');
    await job().run(await ctxOf(w));
    expect(w.wa.last()).toContain('*Festa de fim de ano* faltam *4 dias*');
  });
});
