import { afterEach, describe, expect, it } from 'vitest';
import { GROUP, world, type World } from './helpers.js';
import { weeklyCheck } from '../src/features/inativos/index.js';
import { curiarJob, periodOf } from '../src/features/curiar/index.js';

const ADMIN = '5511900000001';
const ANA = '5511911111111';
const BRUNO = '5511922222222';
const CAIO = '5511933333333';
const BOT = '5511955555555';

let w: World | undefined;
afterEach(async () => {
  await w?.sql.end();
  w = undefined;
});

async function ctxOf(w: World) {
  return w.runtime.context((await w.runtime.activeBots())[0]!);
}

/** Remoção de mentira que tira a pessoa da lista do grupo (como o WhatsApp faz de verdade). */
const kick = (w: World, removed: string[]) => async (_c: string, jid: string) => {
  removed.push(jid);
  w.wa.members = w.wa.members.filter((m) => m.jid !== jid && m.lid !== jid && `${m.phone}@s.whatsapp.net` !== jid);
};

const at = (day: number, hour = 12) => new Date(Date.UTC(2026, 10, day, hour + 3)); // horário de Brasília

describe('aviso de sumidos (#ativarBAN)', () => {
  it('avisa toda semana, zera quando a pessoa fala e remove depois do 3º aviso', async () => {
    w = await world();
    w.wa.members = [
      { jid: `${ADMIN}@s.whatsapp.net`, phone: ADMIN },
      { jid: `${ANA}@s.whatsapp.net`, phone: ANA },
      { jid: `${BRUNO}@s.whatsapp.net`, phone: BRUNO },
      { jid: `${CAIO}@s.whatsapp.net`, phone: CAIO, admin: true },
      { jid: `${BOT}@s.whatsapp.net`, phone: BOT },
    ];
    // o bot aprende o próprio número das mensagens que ele mesmo manda
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    w.runtime.invalidate();

    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T15:00:00Z', text: '#ativarBAN' });
    expect(w.wa.last()).toContain('Só os admins');
    w.now.value = at(9);
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:01:00Z', text: '#ativarBAN' });
    expect(w.wa.last()).toContain('Aviso de sumidos ligado');

    w.now.value = at(16);
    const ctx = await ctxOf(w);
    w.wa.clear();
    await weeklyCheck(ctx);
    // Ana falou só no dia 9, Bruno nunca falou: 7 dias depois de ligar, os dois são avisados
    expect(w.wa.sent).toHaveLength(1);
    expect(w.wa.last()).toContain('Sumidos da semana');
    expect(w.wa.last()).toContain('aviso 1 de 3');
    expect(w.wa.last()).toContain('• *Ana* (+55 11 91111-1111): 7 dias sem interagir (aviso 1 de 3)');
    expect(w.wa.last()).toContain('+55 11 92222-2222: nenhuma mensagem desde que comecei a acompanhar (aviso 1 de 3)');
    expect(w.wa.last()).not.toContain('93333'); // admin do grupo
    expect(w.wa.last()).not.toContain('95555'); // o próprio bot
    expect(w.wa.last()).not.toContain('90000'); // admin do bot

    // rodar de novo na mesma semana não repete
    w.wa.clear();
    await weeklyCheck(ctx);
    expect(w.wa.sent).toHaveLength(0);

    // Ana fala: avisos zerados; Bruno continua sumido
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-18T12:00:00Z', image: { sha: 'f1' } });
    w.now.value = at(23);
    await weeklyCheck(ctx);
    expect(w.wa.last()).toContain('aviso 2 de 3');
    expect(w.wa.last()).not.toContain('Ana');
    w.now.value = at(30);
    await weeklyCheck(ctx);
    expect(w.wa.last()).toContain('aviso 3 de 3, último');

    // 4ª semana: sem como remover, pede aos admins
    w.now.value = new Date('2026-12-07T15:00:00Z');
    await weeklyCheck(ctx);
    expect(w.wa.last()).toContain('Admins:');
    expect(w.wa.last()).toContain('+55 11 92222-2222');

    // com remoção e menções no provedor
    const removed: string[] = [];
    const mentioned: string[][] = [];
    Object.assign(w.wa, {
      removeParticipant: kick(w, removed),
      sendTextMentions: async (chat: string, text: string, jids: string[]) => {
        mentioned.push(jids);
        w!.wa.sent.push({ chat, text });
      },
    });
    w.now.value = new Date('2026-12-14T15:00:00Z');
    await weeklyCheck(await ctxOf(w));
    expect(removed).toEqual([`${BRUNO}@s.whatsapp.net`]);
    expect(w.wa.last()).toContain('Saíram do grupo');
    // Ana sumiu desde 18/11: avisada com menção
    expect(mentioned.at(-1)).toEqual([`${ANA}@s.whatsapp.net`]);
    expect(w.wa.sent.findLast((s) => s.text.includes('Sumidos'))?.text).toContain(`@${ANA}`);

    await w.send({ phone: ADMIN, at: '2026-12-14T16:00:00Z', text: '#desativarBAN' });
    expect(w.wa.last()).toContain('desligado');
    w.wa.clear();
    w.now.value = new Date('2026-12-21T15:00:00Z');
    await weeklyCheck(await ctxOf(w));
    expect(w.wa.sent).toHaveLength(0);
  });
});

describe('aviso de sumidos em grupo que só manda LID', () => {
  it('quem fala no grupo não aparece como sumido e #sumidos mostra a lista sem avisar', async () => {
    w = await world();
    w.wa.members = [
      { jid: `${ADMIN}@s.whatsapp.net`, phone: ADMIN },
      { jid: '111111111111111@lid', lid: '111111111111111@lid', phone: '111111111111111' },
      { jid: '222222222222222@lid', lid: '222222222222222@lid', phone: '222222222222222' },
      { jid: '333333333333333@lid', lid: '333333333333333@lid', phone: '333333333333333' },
    ];
    // o bot já aprendeu o telefone de Ana e Bruno pelas mensagens; o terceiro nunca falou
    await w.sql`insert into wa_contacts (connection_id, lid, phone)
      select id, '111111111111111@lid', ${ANA} from wa_connections union all
      select id, '222222222222222@lid', ${BRUNO} from wa_connections`;

    w.now.value = at(9);
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:01:00Z', text: '#ativarBAN' });
    expect(w.wa.last()).toContain('primeiro aviso pode sair na segunda 16/11');

    await w.send({ phone: ADMIN, at: '2026-11-10T15:00:00Z', text: '#sumidos' });
    expect(w.wa.last()).toContain('Ligado desde 09/11');
    expect(w.wa.last()).toContain('Hoje ninguém seria avisado');
    expect(w.wa.last()).toContain('1 com o número escondido');

    // Ana fala todo dia; Bruno sumiu
    for (const d of [12, 14, 15]) await w.send({ phone: ANA, name: 'Ana', at: `2026-11-${d}T12:00:00Z`, text: 'oi' });
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T14:00:00Z', text: 'oi' });

    w.now.value = at(16, 13);
    w.wa.clear();
    await w.send({ phone: ADMIN, at: '2026-11-16T16:00:00Z', text: '#sumidos' });
    expect(w.wa.last()).toContain('estas 2 pessoas seriam avisadas');
    expect(w.wa.last()).toContain('*Bruno* (+55 11 92222-2222): 7 dias sem interagir, 0 de 3 avisos');
    expect(w.wa.last()).toContain('alguém com o número escondido pelo WhatsApp (final 3333): nunca falou');
    expect(w.wa.last()).not.toContain('Ana');

    w.now.value = at(16);
    w.wa.clear();
    await weeklyCheck(await ctxOf(w));
    expect(w.wa.sent).toHaveLength(1);
    expect(w.wa.last()).toContain('Bruno');
    expect(w.wa.last()).toContain('aviso 1 de 3');
    expect(w.wa.last()).not.toContain('Ana');
    expect(w.wa.last()).toContain('alguém com o número escondido pelo WhatsApp (final 3333)');
    expect(w.wa.last()).not.toContain('3333333');

    // na semana seguinte Ana continua contando (o registro dela não foi apagado)
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-20T12:00:00Z', text: 'oi' });
    w.now.value = at(23);
    w.wa.clear();
    await weeklyCheck(await ctxOf(w));
    expect(w.wa.last()).toContain('aviso 2 de 3');
    expect(w.wa.last()).not.toContain('Ana');
  });

  it('#carrodoban roda a verificação na hora (só admins)', async () => {
    w = await world();
    w.wa.members = [
      { jid: `${ADMIN}@s.whatsapp.net`, phone: ADMIN },
      { jid: `${BRUNO}@s.whatsapp.net`, phone: BRUNO },
    ];
    w.now.value = at(9);
    await w.send({ phone: ADMIN, at: '2026-11-09T15:00:00Z', text: '#carrodoban' });
    expect(w.wa.last()).toContain('está desligado');
    await w.send({ phone: ADMIN, at: '2026-11-09T15:01:00Z', text: '#ativarBAN' });
    await w.send({ phone: ADMIN, at: '2026-11-09T15:02:00Z', text: '#carrodoban' });
    expect(w.wa.last()).toContain('não achou ninguém');
    await w.send({ phone: BRUNO, at: '2026-11-09T15:03:00Z', text: '#carro do ban' });
    expect(w.wa.last()).toContain('Só os admins');

    w.now.value = at(19); // quinta, 10 dias depois
    await w.send({ phone: ADMIN, at: '2026-11-19T15:00:00Z', text: '#CarroDoBan' });
    expect(w.wa.last()).toContain('Sumidos da semana');
    expect(w.wa.last()).toContain('aviso 1 de 3');
    // a rotina de segunda não repete o aviso dado há menos de 6 dias
    w.now.value = at(23);
    w.wa.clear();
    await weeklyCheck(await ctxOf(w));
    expect(w.wa.sent).toHaveLength(0);
  });

  it('quem só tem LID: avisa pelo nome, conta mensagem pelo LID e remove pelo LID', async () => {
    w = await world();
    const LID_ZE = '444444444444444@lid';
    const LID_LIA = '555555555555555@lid';
    w.wa.members = [
      { jid: `${ADMIN}@s.whatsapp.net`, phone: ADMIN },
      { jid: LID_ZE, lid: LID_ZE, phone: '444444444444444', name: 'Zé' },
      { jid: LID_LIA, lid: LID_LIA, phone: '555555555555555', name: 'Lia' },
    ];
    const removed: string[] = [];
    Object.assign(w.wa, { removeParticipant: kick(w, removed) });
    w.now.value = at(9);
    await w.send({ phone: ADMIN, at: '2026-11-09T15:01:00Z', text: '#ativarBAN' });

    // Lia fala, mas a mensagem chega só com o LID (sem telefone)
    for (const d of [12, 19, 26])
      await w.send({ phone: '', lid: LID_LIA, name: 'Lia', at: `2026-11-${d}T12:00:00Z`, text: 'oi' });

    for (const [day, n] of [[16, 1], [23, 2], [30, 3]] as const) {
      w.now.value = at(day);
      w.wa.clear();
      await weeklyCheck(await ctxOf(w));
      expect(w.wa.last()).toContain(`*Zé* (número escondido pelo WhatsApp, final 4444): nenhuma mensagem desde que comecei a acompanhar (aviso ${n} de 3`);
      expect(w.wa.last()).not.toContain('Lia');
    }
    w.now.value = new Date('2026-12-07T15:00:00Z');
    w.wa.clear();
    await weeklyCheck(await ctxOf(w));
    expect(removed).toEqual([LID_ZE]);
    expect(w.wa.last()).toContain('Saíram do grupo');
    expect(w.wa.last()).toContain('*Zé*');
  });

  it('remoção: usa o telefone mesmo quando a lista vem por LID e confere se a pessoa saiu', async () => {
    w = await world();
    const LID_BRUNO = '222222222222222@lid';
    const LID_CAIO = '333333333333333@lid';
    w.wa.members = [
      { jid: `${ADMIN}@s.whatsapp.net`, phone: ADMIN },
      { jid: LID_BRUNO, lid: LID_BRUNO, phone: '222222222222222' },
      { jid: LID_CAIO, lid: LID_CAIO, phone: '333333333333333' },
    ];
    await w.sql`insert into wa_contacts (connection_id, lid, phone)
      select id, ${LID_BRUNO}, ${BRUNO} from wa_connections union all
      select id, ${LID_CAIO}, ${CAIO} from wa_connections`;
    const tried: string[] = [];
    w.wa.removeParticipant = async (_c: string, jid: string) => {
      tried.push(jid);
      if (jid.endsWith('@lid')) throw new Error('AvisaAPI POST /group/update respondeu 400');
      // Caio: a AvisaAPI responde OK, mas ele continua no grupo
      if (jid === `${BRUNO}@s.whatsapp.net`) w!.wa.members = w!.wa.members.filter((m) => m.jid !== LID_BRUNO);
    };
    w.now.value = at(9);
    await w.send({ phone: ADMIN, at: '2026-11-09T15:01:00Z', text: '#ativarBAN' });
    for (const day of [16, 23, 30]) {
      w.now.value = at(day);
      await weeklyCheck(await ctxOf(w));
    }
    w.now.value = new Date('2026-12-07T15:00:00Z');
    w.wa.clear();
    const r = await weeklyCheck(await ctxOf(w));
    expect(r).toMatchObject({ removed: 1, manual: 1 });
    expect(tried).toEqual([`${BRUNO}@s.whatsapp.net`, `${CAIO}@s.whatsapp.net`, LID_CAIO]);
    expect(w.wa.sent.map((x) => x.text).join('\n')).toContain('Saíram do grupo');
    expect(w.wa.last()).toContain('Admins:');
    expect(w.wa.last()).toContain('+55 11 93333-3333');
    expect(w.wa.last()).not.toContain('92222');
  });

  it('não avisa ninguém se a lista do grupo vier vazia', async () => {
    w = await world();
    w.now.value = at(9);
    await w.send({ phone: ADMIN, at: '2026-11-09T15:01:00Z', text: '#ativarBAN' });
    await w.send({ phone: ADMIN, at: '2026-11-09T15:02:00Z', text: '#sumidos' });
    expect(w.wa.last()).toContain('Não consegui ver quem está no grupo');
    w.now.value = at(30);
    w.wa.clear();
    await weeklyCheck(await ctxOf(w));
    expect(w.wa.sent).toHaveLength(0);
  });
});

describe('#curiar', () => {
  it('admin liga e desliga o pedido de fotos', async () => {
    w = await world();
    const ctx = await ctxOf(w);
    w.now.value = at(9, 10);
    await curiarJob(ctx);
    expect(w.wa.sent).toHaveLength(0);

    await w.send({ phone: ANA, at: '2026-11-09T12:00:00Z', text: '#curiar' });
    expect(w.wa.last()).toContain('Só os admins');
    await w.send({ phone: ADMIN, at: '2026-11-09T12:01:00Z', text: '#curiar' });
    expect(w.wa.last()).toContain('Pedido de fotos ligado');

    w.ai.textAnswer = '📸 Bom dia, alunos! Mostrem o que estão fazendo!';
    await curiarJob(ctx);
    expect(w.ai.prompts.at(-1)).toContain('de manhã (10h)');
    expect(w.wa.last()).toBe('📸 Bom dia, alunos! Mostrem o que estão fazendo!');

    await w.send({ phone: ADMIN, at: '2026-11-09T12:02:00Z', text: '#nãocuriar' });
    expect(w.wa.last()).toContain('desligado');
    const n = w.wa.sent.length;
    await curiarJob(ctx);
    expect(w.wa.sent).toHaveLength(n);
    expect([periodOf(10), periodOf(15), periodOf(21)]).toEqual(['manha', 'tarde', 'noite']);
  });

  it('marca todo mundo do grupo, menos o próprio bot', async () => {
    w = await world();
    w.wa.members = [
      { jid: `${ANA}@s.whatsapp.net`, phone: ANA },
      { jid: '123456789@lid', phone: BRUNO },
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
    await w.send({ phone: ADMIN, at: '2026-11-09T12:01:00Z', text: '#curiar' });
    w.now.value = at(9, 15);
    w.ai.textAnswer = '📸 Boa tarde! Foto agora!';
    await curiarJob(await ctxOf(w));
    expect(w.wa.last()).toBe('📸 Boa tarde! Foto agora!');
    expect(mentioned).toEqual([[`${ANA}@s.whatsapp.net`, `${BRUNO}@s.whatsapp.net`]]);

    // se marcar falhar, manda sem marcar
    Object.assign(w.wa, { sendTextMentions: async () => { throw new Error('boom'); } });
    await curiarJob(await ctxOf(w));
    expect(w.wa.last()).toBe('📸 Boa tarde! Foto agora!');
  });
});

describe('#curiar com LID', () => {
  it('troca o LID pelo telefone conhecido e, se a lista vier vazia, marca quem já falou no grupo', async () => {
    w = await world();
    // grupo novo: a AvisaAPI manda só o LID, e o "telefone" vira os dígitos do LID
    w.wa.members = [
      { jid: '111111111111111@lid', lid: '111111111111111@lid', phone: '111111111111111' },
      { jid: '222222222222222@lid', lid: '222222222222222@lid', phone: '222222222222222' },
      { jid: '333333333333333@lid', lid: '333333333333333@lid', phone: '333333333333333' },
    ];
    await w.sql`insert into wa_contacts (connection_id, lid, phone)
      select id, '111111111111111@lid', ${ANA} from wa_connections union all
      select id, '222222222222222@lid', ${BRUNO} from wa_connections`;
    const mentioned: string[][] = [];
    Object.assign(w.wa, {
      sendTextMentions: async (chat: string, text: string, jids: string[]) => {
        mentioned.push(jids);
        w!.wa.sent.push({ chat, text });
      },
    });
    w.runtime.invalidate();
    await w.send({ phone: ADMIN, at: '2026-11-09T12:01:00Z', text: '#curiar' });
    w.now.value = at(9, 15);
    await curiarJob(await ctxOf(w));
    // o terceiro LID não tem telefone conhecido: completa com quem já falou no grupo (o admin)
    expect(mentioned.at(-1)).toEqual([`${ANA}@s.whatsapp.net`, `${BRUNO}@s.whatsapp.net`, `${ADMIN}@s.whatsapp.net`]);
    expect(mentioned.at(-1)!.some((j) => j.startsWith('333'))).toBe(false);

    // lista vazia: usa quem já falou no grupo
    w.wa.members = [];
    await w.send({ phone: CAIO, name: 'Caio', at: '2026-11-09T15:30:00Z', text: 'oi' });
    await curiarJob(await ctxOf(w));
    expect(mentioned.at(-1)).toEqual(expect.arrayContaining([`${ADMIN}@s.whatsapp.net`, `${CAIO}@s.whatsapp.net`]));
  });
});

describe('#promover e #demover', () => {
  it('admin promove e demove pelo @, sem ficar sem admin', async () => {
    w = await world();
    await w.send({ phone: ANA, at: '2026-11-09T12:00:00Z', text: '#promover @Bruno', mentions: [`${BRUNO}@s.whatsapp.net`] });
    expect(w.wa.last()).toContain('Só os admins');

    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T12:00:30Z', text: 'oi' });
    await w.send({ phone: ADMIN, at: '2026-11-09T12:01:00Z', text: '#promover @Bruno', mentions: [`${BRUNO}@s.whatsapp.net`] });
    expect(w.wa.last()).toBe('🛡️ *Bruno* agora é admin do bot.');
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T12:02:00Z', text: '#admins' });
    expect(w.wa.last()).toContain('• Bruno');

    // Bruno, agora admin, demove o Felipe
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T12:03:00Z', text: '#demover @Felipe', mentions: [`${ADMIN}@s.whatsapp.net`] });
    expect(w.wa.last()).toContain('não é mais admin');
    expect((await w.sql`select phone from bot_admins`).map((r) => r.phone)).toEqual([BRUNO]);

    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T12:04:00Z', text: '#demover @Bruno', mentions: [`${BRUNO}@s.whatsapp.net`] });
    expect(w.wa.last()).toContain('pelo menos um admin');
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T12:05:00Z', text: '#demover' });
    expect(w.wa.last()).toContain('Marque quem');
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T12:06:00Z', text: '#promover 11 91111-1111' });
    expect(w.wa.last()).toContain('agora é admin');
  });
});

describe('#ban', () => {
  it('só admin, exige citar a mensagem, protege admins e remove (ou pede aos admins)', async () => {
    w = await world();
    const quoted = (phone: string) => ({ id: 'X1', participant: `${phone}@s.whatsapp.net` });
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T15:00:00Z', text: '#ban', quoted: quoted(BRUNO) });
    expect(w.wa.last()).toContain('Só os admins podem remover');
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:01:00Z', text: '#ban' });
    expect(w.wa.last()).toContain('respondendo');
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:02:00Z', text: '#ban', quoted: quoted(ADMIN) });
    expect(w.wa.last()).toContain('admin do bot');

    // sem como remover pela API: pede aos admins
    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T15:03:00Z', text: 'oi' });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:04:00Z', text: '#ban', quoted: quoted(BRUNO) });
    expect(w.wa.last()).toContain('Não consegui remover *Bruno*');

    const removed: string[] = [];
    w.wa.removeParticipant = async (_chat: string, jid: string) => {
      removed.push(jid);
    };
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:05:00Z', text: '#BAN', quoted: quoted(BRUNO) });
    expect(removed).toEqual([`${BRUNO}@s.whatsapp.net`]);
    expect(w.wa.last()).toContain('*Bruno* foi removido(a) do grupo');
  });
});

describe('#superban', () => {
  const quoted = (phone: string) => ({ id: 'X1', participant: `${phone}@s.whatsapp.net` });
  const m = (phone: string, admin = false) => ({ jid: `${phone}@s.whatsapp.net`, phone, admin });

  it('tira a pessoa de todos os grupos da comunidade em que o bot é admin e avisa dos outros', async () => {
    w = await world();
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    w.runtime.invalidate();
    const groups = [
      { jid: GROUP, name: 'Rolês', isParent: false, isAnnounce: false, members: [m(ADMIN), m(BRUNO), m(BOT, true)] },
      { jid: 'trilhas@g.us', name: 'Trilhas', isParent: false, isAnnounce: false, members: [m(BRUNO), m(BOT, true)] },
      { jid: 'festas@g.us', name: 'Festas', isParent: false, isAnnounce: false, members: [m(BRUNO), m(BOT)] },
      { jid: 'chefes@g.us', name: 'Chefes', isParent: false, isAnnounce: false, members: [m(BRUNO, true), m(BOT, true)] },
      { jid: 'livros@g.us', name: 'Livros', isParent: false, isAnnounce: false, members: [m(ANA), m(BOT, true)] },
      { jid: 'com@g.us', name: 'Turma', isParent: true, isAnnounce: false, members: [] },
    ];
    const removed: [string, string][] = [];
    Object.assign(w.wa, {
      communityGroups: async () => ({ parentJid: 'com@g.us', name: 'Turma', groups }),
      removeParticipant: async (chat: string, jid: string) => {
        removed.push([chat, jid]);
        const g = groups.find((x) => x.jid === chat)!;
        g.members = g.members.filter((x) => x.jid !== jid);
      },
    });
    w.wa.members = groups[0]!.members;

    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T15:00:00Z', text: '#superban', quoted: quoted(BRUNO) });
    expect(w.wa.last()).toContain('Só os admins');
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:01:00Z', text: '#superban' });
    expect(w.wa.last()).toContain('respondendo');
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:02:00Z', text: '#superban', quoted: quoted(BOT) });
    expect(w.wa.last()).toContain('mim mesmo');

    await w.send({ phone: BRUNO, name: 'Bruno', at: '2026-11-09T15:03:00Z', text: 'oi' });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:04:00Z', text: '#Super Ban', quoted: quoted(BRUNO) });
    expect(removed).toEqual([
      [GROUP, `${BRUNO}@s.whatsapp.net`],
      ['trilhas@g.us', `${BRUNO}@s.whatsapp.net`],
    ]);
    const r = w.wa.last();
    expect(r).toContain('*Bruno* foi removido(a) de 2 grupos da comunidade *Turma*');
    expect(r).toContain('• *Rolês*\n• *Trilhas*');
    expect(r).toContain('Não sou admin destes grupos');
    expect(r).toContain('• *Festas*');
    expect(r).toContain('admin destes grupos, então não mexi:\n• *Chefes*');
    expect(r).not.toContain('Livros');
  });

  it('grupo fora de comunidade e AvisaAPI que diz que tirou mas não tira', async () => {
    w = await world();
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    w.runtime.invalidate();
    Object.assign(w.wa, { communityGroups: async () => null, removeParticipant: async () => {} });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:00:00Z', text: '#superban', quoted: quoted(BRUNO) });
    expect(w.wa.last()).toContain('não faz parte* de uma Comunidade');

    const groups = [{ jid: GROUP, name: 'Rolês', isParent: false, isAnnounce: false, members: [m(BRUNO), m(BOT, true)] }];
    Object.assign(w.wa, { communityGroups: async () => ({ parentJid: 'com@g.us', groups }) });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:01:00Z', text: '#superban', mentions: [`${BRUNO}@s.whatsapp.net`] });
    expect(w.wa.last()).toContain('Não consegui remover');
    expect(w.wa.last()).toContain('o WhatsApp não removeu destes');
    expect(w.wa.last()).toContain('• *Rolês*');
  });

  it('sendo admin da comunidade, tira da comunidade e com isso dos grupos em que o bot não é admin', async () => {
    w = await world();
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    await w.sql`insert into wa_contacts (connection_id, lid, phone) values (${w.connectionId}, '777@lid', ${BRUNO})`;
    w.runtime.invalidate();
    // o grupo de avisos mostra só o LID; tirar da comunidade não tira de lá (como no WhatsApp de verdade)
    const groups = [
      { jid: GROUP, name: 'Rolês', isParent: false, isAnnounce: false, members: [m(ADMIN), m(BOT)] },
      { jid: 'festas@g.us', name: 'Festas', isParent: false, isAnnounce: false, members: [m(BRUNO), m(BOT)] },
      { jid: 'avisos@g.us', name: 'Turma', isParent: false, isAnnounce: true, members: [{ jid: '777@lid', lid: '777@lid', phone: '777' }, m(BOT, true)] },
    ];
    const removed: [string, string][] = [];
    Object.assign(w.wa, {
      communityGroups: async () => ({ parentJid: 'com@g.us', name: 'Turma', groups }),
      removeParticipant: async (chat: string, jid: string) => {
        removed.push([chat, jid]);
        if (chat === 'com@g.us') for (const g of groups) if (!g.isAnnounce) g.members = g.members.filter((x) => x.jid !== jid);
        if (chat === 'avisos@g.us') {
          if (!jid.endsWith('@lid')) throw new Error('lá só vale o LID');
          groups[2]!.members = groups[2]!.members.filter((x) => x.jid !== jid);
        }
      },
    });
    w.wa.members = groups[0]!.members;
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:00:00Z', text: '#superban', mentions: [`${BRUNO}@s.whatsapp.net`] });
    expect(removed).toEqual([
      ['com@g.us', `${BRUNO}@s.whatsapp.net`],
      ['avisos@g.us', `${BRUNO}@s.whatsapp.net`],
      ['avisos@g.us', '777@lid'],
    ]);
    const r = w.wa.last();
    expect(r).toContain('e da própria comunidade');
    expect(r).toContain('• *Festas*');
    expect(r).toContain('• o grupo de avisos (*Turma*)');
    expect(r).not.toContain('Não sou admin');
    expect(r).not.toContain('não removeu');
    expect(r).toContain('Como sou admin da comunidade');
  });
});

describe('#superban pelo número', () => {
  it('entende o número em vários formatos', async () => {
    const { typedJid } = await import('../src/features/superban/index.js');
    expect(typedJid('#superban 11 99999-8888')).toBe('5511999998888@s.whatsapp.net');
    expect(typedJid('#superban +55 (11) 99999-8888')).toBe('5511999998888@s.whatsapp.net');
    expect(typedJid('#superban 011999998888')).toBe('5511999998888@s.whatsapp.net');
    expect(typedJid('#superban 5511999998888')).toBe('5511999998888@s.whatsapp.net');
    expect(typedJid('#superban')).toBeUndefined();
    expect(typedJid('#superban 1234')).toBeUndefined();
  });

  it('no grupo dos admins, tira pelo número quem nem está no grupo', async () => {
    w = await world();
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    w.runtime.invalidate();
    const m = (phone: string, admin = false) => ({ jid: `${phone}@s.whatsapp.net`, phone, admin });
    const groups = [
      { jid: GROUP, name: 'Admins', isParent: false, isAnnounce: false, members: [m(ADMIN), m(BOT, true)] },
      { jid: 'trilhas@g.us', name: 'Trilhas', isParent: false, isAnnounce: false, members: [m(BRUNO), m(BOT, true)] },
    ];
    const removed: [string, string][] = [];
    Object.assign(w.wa, {
      communityGroups: async () => ({ parentJid: 'com@g.us', name: 'Turma', groups }),
      removeParticipant: async (chat: string, jid: string) => {
        removed.push([chat, jid]);
        const g = groups.find((x) => x.jid === chat)!;
        g.members = g.members.filter((x) => x.jid !== jid);
      },
    });
    w.wa.members = groups[0]!.members;
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:00:00Z', text: '#superban +55 11 92222-2222' });
    expect(removed).toEqual([['trilhas@g.us', `${BRUNO}@s.whatsapp.net`]]);
    expect(w.wa.last()).toContain('removido(a) de 1 grupo da comunidade *Turma*');
  });
});

describe('#superban respondendo à lista do #semgrupo', () => {
  it('acha os números na mensagem do bot, pede #sim e bane todos', async () => {
    const { phonesInText } = await import('../src/features/superban/index.js');
    expect(phonesInText('• *Ana* (+55 11 91111-1111)\n• +55 75 9208-2805\nParaty - 29/01/2027')).toEqual(['5511911111111', '557592082805']);

    w = await world();
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    w.runtime.invalidate();
    const m = (phone: string, admin = false) => ({ jid: `${phone}@s.whatsapp.net`, phone, admin });
    const groups = [
      { jid: GROUP, name: 'Admins', isParent: false, isAnnounce: false, members: [m(ADMIN), m(BOT, true)] },
      { jid: 'trilhas@g.us', name: 'Trilhas', isParent: false, isAnnounce: false, members: [m(BRUNO), m(BOT, true)] },
      { jid: 'avisos@g.us', name: 'Turma', isParent: false, isAnnounce: true, members: [m(ANA), m(BRUNO), m(BOT, true)] },
    ];
    const removed: [string, string][] = [];
    Object.assign(w.wa, {
      communityGroups: async () => ({ parentJid: 'com@g.us', name: 'Turma', groups }),
      removeParticipant: async (chat: string, jid: string) => {
        removed.push([chat, jid]);
        for (const g of groups) if (chat === 'com@g.us' || g.jid === chat) g.members = g.members.filter((x) => x.jid !== jid);
      },
    });
    w.wa.members = groups[0]!.members;
    const lista = `🏘️ Na comunidade *Turma*, mas em nenhum grupo* (3):\n• *Ana* (+55 11 91111-1111)\n• +55 11 92222-2222\n• Felipe (+55 11 90000-0001)`;
    const quoted = { id: 'B1', participant: `${BOT}@s.whatsapp.net`, text: lista };

    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:00:00Z', text: '#superban', quoted });
    expect(w.wa.last()).toContain('Superban em 3 pessoa(s)');
    expect(w.wa.last()).toContain('Responda #sim');
    expect(removed).toEqual([]);
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:01:00Z', text: '#sim' });
    expect(removed.map((r) => r[0])).toEqual(['com@g.us', 'avisos@g.us', 'trilhas@g.us', 'com@g.us', 'avisos@g.us']);
    const r = w.wa.last();
    expect(r).toContain('*Superban* na comunidade *Turma*');
    expect(r).toContain('Não mexi:');
    expect(r).toContain('é admin do bot');
    expect(groups[2]!.members.map((x) => x.phone)).toEqual([BOT]);

    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:02:00Z', text: '#superban', quoted });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:03:00Z', text: '#não' });
    expect(w.wa.last()).toContain('Superban cancelado');
  });
});

describe('#semgrupo / #removersemgrupo', () => {
  const m = (phone: string, admin = false) => ({ jid: `${phone}@s.whatsapp.net`, phone, admin });
  const DANI = '5511944444444';
  const EDU = '5511966666666';

  it('lista quem está na comunidade sem grupo e remove depois do #sim', async () => {
    w = await world();
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    await w.sql`insert into wa_contacts (connection_id, lid, phone) values (${w.connectionId}, '444@lid', ${DANI})`;
    w.runtime.invalidate();
    const groups = [
      { jid: GROUP, name: 'Rolês', isParent: false, isAnnounce: false, members: [m(ADMIN), m(ANA), m(BOT)] },
      { jid: 'trilhas@g.us', name: 'Trilhas', isParent: false, isAnnounce: false, members: [{ jid: '222@lid', lid: '222@lid', phone: '222' }] },
      {
        jid: 'avisos@g.us',
        name: 'Turma',
        isParent: false,
        isAnnounce: true,
        // o grupo de avisos mostra só LID: Ana pelo telefone, Bruno = 222 (está em Trilhas), Dani = 444 (conhecido), 999 desconhecido
        members: [m(ADMIN), m(ANA), m(BOT, true), m(CAIO, true), { jid: '222@lid', lid: '222@lid', phone: '222' }, { jid: '444@lid', lid: '444@lid', phone: '444' }, m(EDU)],
      },
      { jid: 'com@g.us', name: 'Turma', isParent: true, isAnnounce: false, members: [] },
    ];
    const removed: [string, string][] = [];
    Object.assign(w.wa, {
      communityGroups: async () => ({ parentJid: 'com@g.us', name: 'Turma', groups }),
      removeParticipant: async (chat: string, jid: string) => {
        removed.push([chat, jid]);
        if (chat === 'com@g.us') groups[2]!.members = groups[2]!.members.filter((x) => x.jid !== jid && `${x.lid}` !== jid && `${x.phone}@s.whatsapp.net` !== jid.replace(/@lid$/, '@x'));
      },
    });
    w.wa.members = groups[0]!.members;

    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T15:00:00Z', text: '#semgrupo' });
    expect(w.wa.last()).toContain('Só os admins');

    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:01:00Z', text: '#sem grupo' });
    let r = w.wa.last();
    expect(r).toContain('mas em nenhum grupo* (2)');
    expect(r).toContain('+55 11 94444-4444');
    expect(r).toContain('+55 11 96666-6666');
    expect(r).not.toContain('91111'); // Ana está em Rolês
    expect(r).not.toContain('93333'); // admin
    expect(r).toContain('Conferi 2 grupos: *Rolês*, *Trilhas*');
    expect(removed).toEqual([]);

    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:02:00Z', text: '#removersemgrupo' });
    expect(w.wa.last()).toContain('Responda #sim');
    await w.send({ phone: ANA, name: 'Ana', at: '2026-11-09T15:03:00Z', text: '#sim' });
    expect(w.wa.last()).toContain('Só o admin que mandou');
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:04:00Z', text: '#sim' });
    expect(removed).toEqual([
      ['com@g.us', `${DANI}@s.whatsapp.net`],
      ['com@g.us', `${EDU}@s.whatsapp.net`],
    ]);
    r = w.wa.last();
    expect(r).toContain('Tirei 1 pessoa(s)');
    expect(r).toContain('O WhatsApp não tirou estas');
    expect(r).toContain('94444-4444'); // na lista nova ainda aparece pelo LID

    // #sim sem pedido pendente: não responde nada
    w.wa.clear();
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:05:00Z', text: '#sim' });
    expect(w.wa.sent).toHaveLength(0);
  });

  it('#não cancela e sem ser admin da comunidade não remove', async () => {
    w = await world();
    await w.sql`update wa_connections set own_phone = ${BOT}`;
    w.runtime.invalidate();
    const groups = [
      { jid: GROUP, name: 'Rolês', isParent: false, isAnnounce: false, members: [m(ADMIN), m(BOT)] },
      { jid: 'avisos@g.us', name: 'Turma', isParent: false, isAnnounce: true, members: [m(ADMIN), m(BOT), m(EDU)] },
    ];
    const removed: string[] = [];
    Object.assign(w.wa, { communityGroups: async () => ({ parentJid: 'com@g.us', groups }), removeParticipant: async (_c: string, j: string) => void removed.push(j) });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:00:00Z', text: '#removersemgrupo' });
    expect(w.wa.last()).toContain('precisa ser *admin da comunidade*');
    groups[1]!.members[1] = m(BOT, true);
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:01:00Z', text: '#removersemgrupo' });
    await w.send({ phone: ADMIN, name: 'Felipe', at: '2026-11-09T15:02:00Z', text: '#não' });
    expect(w.wa.last()).toContain('cancelada');
    expect(removed).toEqual([]);
  });
});
