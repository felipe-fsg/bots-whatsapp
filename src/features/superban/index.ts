import type { BotContext, BotModule, CommunityGroups, GroupMember, InboundMessage } from '../../core/types.js';
import { digits, samePhone } from '../../core/phone.js';
import { prettyPhone } from '../boasvindas/index.js';
import { adminOnly } from '../admins/index.js';

/**
 * #superban (grupos sociais, só admins): respondendo à mensagem de alguém (ou marcando com @), tira a pessoa
 * de todos os grupos da mesma Comunidade do WhatsApp em que o número do bot está e é admin.
 * A comunidade vem da lista de grupos da AvisaAPI (LinkedParentJID). Grupos em que o bot não está não aparecem
 * nessa lista, então não dá para tirar a pessoa de lá: a resposta avisa.
 */

interface Target {
  phone: string;
  lid: string;
  jid: string;
}

const COMMAND = /^[#!]super\s*ban(?![\p{L}\p{N}])/iu;

async function ownPhone(ctx: BotContext): Promise<string> {
  const [conn] = await ctx.sql<{ own_phone: string | null }[]>`select own_phone from wa_connections where id = ${ctx.bot.connectionId}`;
  return conn?.own_phone ?? '';
}

async function target(ctx: BotContext, msg: InboundMessage): Promise<Target | null> {
  const jid = msg.quoted?.participant ?? msg.mentions[0];
  if (!jid) return null;
  const phone = jid.endsWith('@s.whatsapp.net') ? digits(jid) : await ctx.contacts.phoneOf(jid, msg.chatJid).catch(() => '');
  return { jid, phone, lid: jid.endsWith('@lid') ? digits(jid) : '' };
}

function isTarget(m: GroupMember, t: Target): boolean {
  if (t.phone && m.phone && samePhone(m.phone, t.phone)) return true;
  const ids = new Set([t.lid, digits(t.jid)].filter(Boolean));
  return [m.jid, m.lid ?? ''].some((v) => v && ids.has(digits(v)));
}

/** Telefone primeiro (é o que o #ban usa e funciona), depois o LID / jid que o grupo mostra. */
function removeIds(m: GroupMember, t: Target): string[] {
  const list = [t.phone ? `${t.phone}@s.whatsapp.net` : '', m.phone && !m.jid.endsWith('@lid') ? `${digits(m.phone)}@s.whatsapp.net` : '', m.lid ?? '', m.jid];
  return [...new Set(list.filter(Boolean).map((j) => j.replace(/:\d+(?=@)/, '')))];
}

const groupLabel = (g: { name?: string; isParent: boolean; isAnnounce: boolean }) =>
  g.isParent ? `a comunidade${g.name ? ` *${g.name}*` : ''}` : g.isAnnounce ? `o grupo de avisos${g.name ? ` (*${g.name}*)` : ''}` : g.name ? `*${g.name}*` : 'um grupo sem nome';

async function superban(ctx: BotContext, msg: InboundMessage): Promise<void> {
  const t = await target(ctx, msg);
  if (!t) return ctx.reply('🚫 Use #superban *respondendo* (citando) a mensagem de quem vai sair de todos os grupos da comunidade (ou marque a pessoa com @).');
  const me = await ownPhone(ctx);
  if (t.phone && me && samePhone(t.phone, me)) return ctx.reply('🚫 Não posso tirar a mim mesmo dos grupos. 😅');
  if (t.phone && (await ctx.isAdmin(t.phone))) return ctx.reply('🚫 Essa pessoa é admin do bot. Use #demover antes, se for o caso.');
  const who = t.phone ? `*${(await ctx.nameOf(t.phone)) || prettyPhone(t.phone)}*` : 'essa pessoa';

  if (typeof ctx.wa.communityGroups !== 'function' || !ctx.wa.removeParticipant) {
    return ctx.reply('🤔 Por aqui não consigo ver os grupos da comunidade. Use #ban em cada grupo.');
  }
  let community: CommunityGroups | null;
  try {
    community = await ctx.wa.communityGroups(msg.chatJid);
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'superban: falhou a lista de grupos');
    return ctx.reply('🤔 Não consegui consultar os grupos no WhatsApp agora. Tente de novo em alguns minutos (ou use #ban aqui).');
  }
  if (!community) {
    return ctx.reply('🏘️ Este grupo *não faz parte* de uma Comunidade do WhatsApp (ou o WhatsApp não informou). Para tirar só daqui, use #ban.');
  }

  const removed: string[] = [];
  const botNotAdmin: string[] = [];
  const failed: string[] = [];
  const targetAdmin: string[] = [];
  const tried = new Map<string, string>();
  // subgrupos primeiro; a própria comunidade por último (tirar de lá pode tirar de tudo de uma vez)
  const groups = [...community.groups].sort((a, b) => Number(a.isParent) - Number(b.isParent));
  for (const g of groups) {
    const member = g.members.find((m) => isTarget(m, t));
    if (!member) continue;
    const label = groupLabel(g);
    const bot = me ? g.members.find((m) => m.phone && samePhone(m.phone, me)) : undefined;
    if (!bot?.admin) {
      if (!g.isParent) botNotAdmin.push(label);
      continue;
    }
    if (member.admin) {
      targetAdmin.push(label);
      continue;
    }
    let ok = false;
    for (const id of removeIds(member, t)) {
      try {
        await ctx.wa.removeParticipant(g.jid, id);
        ok = true;
        break;
      } catch (err) {
        ctx.log.warn({ err: String(err), grupo: g.jid, alvo: id }, 'superban: a AvisaAPI recusou a remoção');
      }
    }
    if (ok) tried.set(g.jid, label);
    else if (!g.isParent) failed.push(label);
  }

  // confere numa lista nova (a AvisaAPI às vezes diz que tirou sem tirar); uma consulta só, para não levar 429
  if (tried.size) {
    let after: CommunityGroups | null = null;
    try {
      after = await ctx.wa.communityGroups(msg.chatJid, true);
    } catch (err) {
      ctx.log.warn({ err: String(err) }, 'superban: não consegui conferir as remoções');
    }
    for (const [jid, label] of tried) {
      const g = after?.groups.find((x) => x.jid === jid);
      const still = g ? g.members.some((m) => isTarget(m, t)) : false;
      if (!still) removed.push(label);
      else if (!label.startsWith('a comunidade')) failed.push(label);
    }
  }
  ctx.log.info({ alvo: t.phone || t.jid, removidos: removed.length, semAdmin: botNotAdmin.length, falhas: failed.length }, 'superban');

  const L: string[] = [];
  const subRemoved = removed.filter((l) => !l.startsWith('a comunidade'));
  const fromParent = removed.some((l) => l.startsWith('a comunidade'));
  if (removed.length) {
    L.push(`🚫 *Superban*: ${who} foi removido(a) de ${subRemoved.length} grupo${subRemoved.length === 1 ? '' : 's'} da comunidade${community.name ? ` *${community.name}*` : ''}${fromParent ? ' e da própria comunidade' : ''}.`);
    if (subRemoved.length) L.push(subRemoved.map((l) => `• ${l}`).join('\n'));
  } else if (!botNotAdmin.length && !failed.length && !targetAdmin.length) {
    L.push(`🤷 Não achei ${who} em nenhum grupo da comunidade que eu enxergo.`);
  } else {
    L.push(`🛡️ Não consegui remover ${who} de nenhum grupo da comunidade sozinho.`);
  }
  if (botNotAdmin.length) L.push('', '⚠️ Não sou admin destes grupos, então não pude remover (me promovam a admin e mandem #superban de novo, ou removam pelo WhatsApp):', botNotAdmin.map((l) => `• ${l}`).join('\n'));
  if (failed.length) L.push('', '⚠️ Tentei, mas o WhatsApp não removeu destes (admins, removam pelo WhatsApp, por favor):', failed.map((l) => `• ${l}`).join('\n'));
  if (targetAdmin.length) L.push('', '⚠️ A pessoa é admin destes grupos, então não mexi:', targetAdmin.map((l) => `• ${l}`).join('\n'));
  if (botNotAdmin.length || failed.length || (!removed.length && t.phone)) {
    if (t.phone) L.push('', `Número: ${prettyPhone(t.phone)}`);
  }
  L.push('', 'Grupos da comunidade em que eu não estou não aparecem para mim: confiram por lá.');
  await ctx.reply(L.join('\n'));
}

/** #superban: só admins; só em grupos sociais (não entra na lista de funções dos módulos profissionais). */
export const superbanFeature: BotModule = {
  id: 'superban',
  async handle(ctx, msg) {
    if (msg.type !== 'text' || !COMMAND.test(msg.text.trim())) return false;
    if (!(await ctx.isAdmin(msg.senderPhone))) {
      await ctx.reply(adminOnly('tirar pessoas de todos os grupos da comunidade'));
      return true;
    }
    await superban(ctx, msg);
    return true;
  },
};
