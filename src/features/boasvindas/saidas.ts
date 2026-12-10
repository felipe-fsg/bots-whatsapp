import type { BotContext } from '../../core/types.js';
import { digits } from '../../core/phone.js';

/** Quanto tempo depois de sair do grupo os dados pessoais da pessoa são apagados (LGPD). */
export const PURGE_AFTER_HOURS = 48;

/**
 * Se a lista da AvisaAPI vier pela metade, pareceria que muita gente saiu de uma vez.
 * Acima disso o bot não anota as saídas (só registra no log), para não apagar dados de quem continua no grupo.
 */
const MASS_LEAVE_MIN = 5;
const MASS_LEAVE_SHARE = 0.3;

const last8 = (s: string) => digits(s).slice(-8);

/** Chave usada em departed_members: 8 últimos dígitos do telefone, ou o LID se o telefone não for conhecido. */
async function departureKey(ctx: BotContext, memberKey: string): Promise<string> {
  if (!memberKey.includes('@')) return last8(memberKey) || memberKey;
  const [row] = await ctx.sql<{ phone: string }[]>`
    select phone from wa_contacts where connection_id = ${ctx.bot.connectionId} and lid = ${memberKey}`;
  const phone = row ? digits(row.phone) : '';
  return phone && phone !== digits(memberKey) ? phone.slice(-8) : memberKey;
}

/**
 * Anota quem saiu (gone = chaves de group_members que não estão mais no grupo) e esquece a saída
 * de quem está no grupo agora (presentPhones = telefones de quem está no grupo; presentKeys = chaves cruas, ex. LIDs).
 */
export async function trackDepartures(
  ctx: BotContext,
  gone: string[],
  known: number,
  presentKeys: string[],
  presentPhones: string[],
): Promise<void> {
  const present = [...new Set([...presentPhones.map(last8).filter((p) => p.length === 8), ...presentKeys])];
  if (present.length) await ctx.sql`delete from departed_members where bot_id = ${ctx.bot.id} and member_key = any(${present}::text[])`;

  if (!gone.length) return;
  if (gone.length >= MASS_LEAVE_MIN && gone.length > known * MASS_LEAVE_SHARE) {
    ctx.log.warn({ gone: gone.length, known }, 'saídas: muita gente sumiu da lista de uma vez; não anoto (lista incompleta?)');
    return;
  }
  for (const key of gone) {
    const k = await departureKey(ctx, key);
    if (present.includes(k)) continue;
    await ctx.sql`insert into departed_members (bot_id, member_key) values (${ctx.bot.id}, ${k}) on conflict do nothing`;
  }
  ctx.log.info({ n: gone.length }, 'saídas: anotei quem saiu do grupo (dados apagados em 48 h se não voltar)');
}

/**
 * Pega também quem já tinha saído antes desta limpeza existir (ou quando a lista da AvisaAPI falhou na hora):
 * quem tem cadastro neste grupo (aniversário, Instagram, estado civil...) e não está na lista de membros
 * entra em departed_members e, se não aparecer em 48 h, tem os dados apagados.
 * Os admins do bot (bot_admins) ficam de fora: o dono pode ser admin sem estar no grupo.
 */
export async function trackFormerMembers(ctx: BotContext, presentPhones: string[]): Promise<number> {
  const present = [...new Set(presentPhones.map(last8).filter((p) => p.length === 8))];
  if (!present.length) return 0;
  const d = (col: string) => ctx.sql`right(regexp_replace(coalesce(${ctx.sql(col)}, ''), '\\D', '', 'g'), 8)`;
  const bot = ctx.bot.id;
  const rows = await ctx.sql<{ k: string }[]>`
    insert into departed_members (bot_id, member_key)
    select ${bot}, k from (
      select member_key as k from birthdays where bot_id = ${bot}
      union select member_key from member_orientations where bot_id = ${bot}
      union select member_key from member_activity where bot_id = ${bot}
      union select member_key from member_message_counts where bot_id = ${bot}
      union select member_key from tarot_readings where bot_id = ${bot}
      union select member_key from horoscope_readings where bot_id = ${bot}
      union select ${d('phone')} from member_instagram where bot_id = ${bot}
      union select ${d('phone')} from member_relationship where bot_id = ${bot}
    ) owners
    where length(k) = 8 and not (k = any(${present}::text[]))
    on conflict do nothing
    returning member_key as k`;
  if (rows.length) ctx.log.info({ n: rows.length }, 'saídas: ex-membros com cadastro no grupo anotados (dados apagados em 48 h se não voltarem)');
  return rows.length;
}

/** Apaga os dados pessoais, neste grupo, de quem saiu há mais de 48 h. Devolve quantas pessoas foram apagadas. */
export async function purgeDeparted(ctx: BotContext, afterHours = PURGE_AFTER_HOURS): Promise<number> {
  const rows = await ctx.sql<{ member_key: string }[]>`
    select member_key from departed_members
    where bot_id = ${ctx.bot.id} and left_at <= now() - make_interval(hours => ${afterHours})`;
  let n = 0;
  for (const { member_key } of rows) {
    // Saiu sem telefone conhecido (só LID): tenta de novo descobrir o telefone.
    const key = member_key.includes('@') ? await departureKey(ctx, member_key) : member_key;
    if (key.length === 8 && !key.includes('@')) {
      await forget(ctx, key);
      n++;
    } else {
      ctx.log.warn({ member: member_key }, 'saídas: não sei o telefone de quem saiu; não consigo apagar os dados');
    }
    await ctx.sql`delete from departed_members where bot_id = ${ctx.bot.id} and member_key = ${member_key}`;
  }
  if (n) ctx.log.info({ n }, 'saídas: dados pessoais de ex-membros apagados (LGPD)');
  return n;
}

/**
 * Tudo que o bot guarda da pessoa NESTE grupo. Não mexe em:
 * - dados do desafio fitness (participantes, check-ins, pontos), para não mudar ranking de ninguém;
 * - nome e LID do WhatsApp (wa_people / wa_contacts), que são do número do bot e valem para outros grupos;
 * - pedidos de #suporte e decisões de laudos, que são registro de trabalho.
 */
async function forget(ctx: BotContext, k: string): Promise<void> {
  const bot = ctx.bot.id;
  await ctx.sql.begin(async (tx) => {
    const d = (col: string) => tx`right(regexp_replace(coalesce(${tx(col)}, ''), '\\D', '', 'g'), 8)`;
    await tx`delete from birthdays where bot_id = ${bot} and member_key = ${k}`;
    await tx`delete from horoscope_readings where bot_id = ${bot} and member_key = ${k}`;
    await tx`delete from tarot_readings where bot_id = ${bot} and member_key = ${k}`;
    await tx`delete from member_orientations where bot_id = ${bot} and member_key = ${k}`;
    await tx`delete from member_activity where bot_id = ${bot} and member_key = ${k}`;
    await tx`delete from member_message_counts where bot_id = ${bot} and member_key = ${k}`;
    await tx`delete from romance_pairs where bot_id = ${bot} and (split_part(pair_key, '|', 1) = ${k} or split_part(pair_key, '|', 2) = ${k})`;
    await tx`delete from member_instagram where bot_id = ${bot} and ${d('phone')} = ${k}`;
    await tx`delete from member_relationship where bot_id = ${bot} and ${d('phone')} = ${k}`;
    await tx`delete from group_messages where bot_id = ${bot} and ${d('sender_phone')} = ${k}`;
    await tx`delete from bot_admins where bot_id = ${bot} and ${d('phone')} = ${k}`;
    await tx`delete from event_attendees where ${d('phone')} = ${k} and event_id in (select id from events where bot_id = ${bot})`;
    await tx`update events set organizer_phone = null, organizer_name = null where bot_id = ${bot} and ${d('organizer_phone')} = ${k}`;
  });
}
