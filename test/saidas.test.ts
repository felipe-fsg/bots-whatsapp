import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { checkMembers } from '../src/features/boasvindas/index.js';
import { world, type World } from './helpers.js';

describe('saídas do grupo (LGPD)', () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });
  afterAll(async () => {
    await w?.sql.end();
  });

  const ANA = '5511922223333';
  const ana = { jid: '2@lid', lid: '2@lid', phone: ANA };
  const others = [1, 4, 5, 6, 7, 8].map((i) => ({ jid: `${i}@lid`, lid: `${i}@lid`, phone: `551190000000${i}` }));

  async function ctx() {
    const bot = (await w.runtime.activeBots())[0]!;
    return { bot, ctx: w.runtime.context(bot) };
  }

  async function seedAna(botId: string) {
    await w.sql`insert into birthdays (bot_id, member_key, phone, day, month) values (${botId}, '22223333', ${ANA}, 15, 3)`;
    await w.sql`insert into member_instagram (bot_id, phone, handle) values (${botId}, ${ANA}, 'ana')`;
    await w.sql`insert into member_relationship (bot_id, phone, status) values (${botId}, ${ANA}, 'solteira')`;
    await w.sql`insert into member_orientations (bot_id, member_key, gender, orientation) values (${botId}, '22223333', 'm', 'bi')`;
    await w.sql`insert into member_message_counts (bot_id, member_key, phone, messages, first_at, last_at) values (${botId}, '22223333', ${ANA}, 3, now(), now())`;
    await w.sql`insert into romance_pairs (bot_id, kind, run_at, pair_key) values (${botId}, 'ship', now(), '00000001|22223333'), (${botId}, 'ship', now(), '00000001|00000004')`;
    await w.sql`insert into group_messages (bot_id, msg_id, sent_at, sender_phone, sender_name, text) values (${botId}, 'm1', now(), ${ANA}, 'Ana', 'oi')`;
    // de outra pessoa: fica
    await w.sql`insert into member_instagram (bot_id, phone, handle) values (${botId}, '5511900000001', 'outro')`;
  }

  async function anaData(botId: string) {
    const [r] = await w.sql<{ n: number }[]>`select
      (select count(*) from birthdays where bot_id = ${botId}) +
      (select count(*) from member_instagram where bot_id = ${botId} and phone = ${ANA}) +
      (select count(*) from member_relationship where bot_id = ${botId}) +
      (select count(*) from member_orientations where bot_id = ${botId}) +
      (select count(*) from member_message_counts where bot_id = ${botId}) +
      (select count(*) from romance_pairs where bot_id = ${botId} and pair_key like '%22223333%') +
      (select count(*) from group_messages where bot_id = ${botId}) as n`;
    return Number(r!.n);
  }

  it('apaga os dados de quem saiu há mais de 48 h e mantém os dos outros', async () => {
    const { bot, ctx: c } = await ctx();
    w.wa.members = [...others, ana];
    await checkMembers(c); // primeira vez: só anota
    await seedAna(bot.id);

    w.wa.members = [...others];
    await checkMembers(c);
    expect(await anaData(bot.id)).toBe(7); // ainda dentro das 48 h
    const [dep] = await w.sql`select member_key from departed_members where bot_id = ${bot.id}`;
    expect(dep?.member_key).toBe('22223333');

    await w.sql`update departed_members set left_at = now() - interval '49 hours'`;
    await checkMembers(c);
    expect(await anaData(bot.id)).toBe(0);
    expect(await w.sql`select 1 from member_instagram where handle = 'outro'`).toHaveLength(1);
    expect(await w.sql`select 1 from romance_pairs where pair_key = '00000001|00000004'`).toHaveLength(1);
    expect(await w.sql`select 1 from departed_members`).toHaveLength(0);
  });

  it('não apaga se a pessoa voltar antes de 48 h', async () => {
    const { bot, ctx: c } = await ctx();
    w.wa.members = [...others, ana];
    await checkMembers(c);
    await seedAna(bot.id);
    w.wa.members = [...others];
    await checkMembers(c);
    w.wa.members = [...others, ana];
    await checkMembers(c);
    expect(await w.sql`select 1 from departed_members`).toHaveLength(0);
    await w.sql`update departed_members set left_at = now() - interval '49 hours'`;
    await checkMembers(c);
    expect(await anaData(bot.id)).toBe(7);
  });

  it('não anota saídas quando a lista vem pela metade', async () => {
    const { ctx: c } = await ctx();
    w.wa.members = [...others, ana];
    await checkMembers(c);
    w.wa.members = [others[0]!];
    await checkMembers(c);
    expect(await w.sql`select 1 from departed_members`).toHaveLength(0);
  });
});

describe('saídas antigas (antes da limpeza existir)', () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });
  afterAll(async () => {
    await w?.sql.end();
  });

  it('anota e apaga, depois de 48 h, cadastros de quem não está mais no grupo', async () => {
    const bot = (await w.runtime.activeBots())[0]!;
    const c = w.runtime.context(bot);
    const members = [1, 4, 5, 6].map((i) => ({ jid: `${i}@lid`, lid: `${i}@lid`, phone: `551190000000${i}` }));
    w.wa.members = members;
    await checkMembers(c); // primeira vez
    // Bia saiu antes da limpeza existir; Caio (membro) também tem cadastro
    await w.sql`insert into member_instagram (bot_id, phone, handle) values (${bot.id}, '5511933334444', 'bia'), (${bot.id}, '5511900000004', 'caio')`;
    await w.sql`insert into birthdays (bot_id, member_key, phone, day, month) values (${bot.id}, '33334444', '5511933334444', 1, 2)`;
    await checkMembers(c);
    expect((await w.sql`select member_key from departed_members`).map((r) => r.member_key)).toEqual(['33334444']);
    await checkMembers(c);
    expect(await w.sql`select 1 from member_instagram where handle = 'bia'`).toHaveLength(1);
    await w.sql`update departed_members set left_at = now() - interval '49 hours'`;
    await checkMembers(c);
    expect(await w.sql`select handle from member_instagram`).toEqual([{ handle: 'caio' }]);
    expect(await w.sql`select 1 from birthdays`).toHaveLength(0);
    expect(await w.sql`select 1 from departed_members`).toHaveLength(0);
  });
});

describe('#limpar', () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });
  afterAll(async () => {
    await w?.sql.end();
  });

  it('admin apaga na hora os dados de quem já saiu; não admin não pode', async () => {
    const bot = (await w.runtime.activeBots())[0]!;
    w.wa.members = [1, 4, 5].map((i) => ({ jid: `${i}@lid`, lid: `${i}@lid`, phone: `551190000000${i}` }));
    w.wa.members.push({ jid: '9@lid', lid: '9@lid', phone: '5511911111111' });
    await w.sql`insert into member_instagram (bot_id, phone, handle) values (${bot.id}, '5511933334444', 'bia'), (${bot.id}, '5511900000004', 'caio')`;
    await w.sql`insert into birthdays (bot_id, member_key, phone, day, month) values (${bot.id}, '33334444', '5511933334444', 1, 2)`;
    const at = '2026-11-09T12:00:00Z';
    await w.send({ phone: '5511911111111', at, text: '#limpar' });
    expect(w.wa.last()).toContain('Só os admins');
    await w.send({ phone: '5511900000001', at, text: '#limpar' });
    expect(w.wa.last()).toContain('Apaguei os dados de 1 pessoa');
    expect(await w.sql`select handle from member_instagram`).toEqual([{ handle: 'caio' }]);
    expect(await w.sql`select 1 from birthdays`).toHaveLength(0);
    await w.send({ phone: '5511900000001', at, text: '#limpar' });
    expect(w.wa.last()).toContain('Tudo limpo');
  });
});
