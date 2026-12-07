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

async function removeFrom(ctx: BotContext, chatJid: string, ids: string[]): Promise<boolean> {
  for (const id of ids) {
    try {
      await ctx.wa.removeParticipant!(chatJid, id);
      return true;
    } catch (err) {
      ctx.log.warn({ err: String(err), grupo: chatJid, alvo: id }, 'superban: a AvisaAPI recusou a remoção');
    }
  }
  return false;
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
  const botNotAdmin = new Map<string, string>();
  const failed: string[] = [];
  const targetAdmin: string[] = [];
  const tried = new Map<string, string>();
  const isBot = (m: GroupMember) => !!me && !!m.phone && samePhone(m.phone, me);
  // admin da comunidade = admin da própria comunidade ou do grupo de avisos (o WhatsApp põe os mesmos admins nos dois)
  const communityAdmin = community.groups.some((g) => (g.isParent || g.isAnnounce) && g.members.some((m) => isBot(m) && m.admin));
  // o grupo de avisos acompanha a comunidade: se dá para tirar da comunidade, não mexe nele separado
  const groups = community.groups.filter((g) => !g.isParent && !(communityAdmin && g.isAnnounce));
  for (const g of groups) {
    const member = g.members.find((m) => isTarget(m, t));
    if (!member) continue;
    const label = groupLabel(g);
    if (!g.members.find(isBot)?.admin) {
      botNotAdmin.set(g.jid, label);
      continue;
    }
    if (member.admin) {
      targetAdmin.push(label);
      continue;
    }
    if (await removeFrom(ctx, g.jid, removeIds(member, t))) tried.set(g.jid, label);
    else failed.push(label);
  }
  // Sendo admin da comunidade, tira também da comunidade: o WhatsApp tira a pessoa da comunidade e de todos os grupos
  // dela, inclusive os em que o bot não está ou não é admin.
  let parentOk = false;
  if (communityAdmin) {
    const parent = community.groups.find((g) => g.isParent);
    const member = parent?.members.find((m) => isTarget(m, t)) ?? { jid: t.jid, phone: t.phone, ...(t.lid ? { lid: `${t.lid}@lid` } : {}) };
    parentOk = await removeFrom(ctx, community.parentJid, removeIds(member, t));
  }

  // confere numa lista nova (a AvisaAPI às vezes diz que tirou sem tirar); uma consulta só, para não levar 429
  if (tried.size || parentOk) {
    let after: CommunityGroups | null = null;
    try {
      after = await ctx.wa.communityGroups(msg.chatJid, true);
    } catch (err) {
      ctx.log.warn({ err: String(err) }, 'superban: não consegui conferir as remoções');
    }
    const gone = (jid: string) => {
      const g = after?.groups.find((x) => x.jid === jid);
      return g ? !g.members.some((m) => isTarget(m, t)) : !!after; // grupo sumiu da lista: a pessoa saiu (ou o bot)
    };
    for (const [jid, label] of tried) {
      if (gone(jid) || !after) removed.push(label);
      else failed.push(label);
    }
    if (parentOk && after) {
      for (const [jid, label] of [...botNotAdmin]) {
        if (gone(jid)) {
          removed.push(label);
          botNotAdmin.delete(jid);
        }
      }
    }
  }
  ctx.log.info({ alvo: t.phone || t.jid, removidos: removed.length, semAdmin: botNotAdmin.size, comunidade: parentOk, falhas: failed.length }, 'superban');

  const L: string[] = [];
  const subRemoved = removed;
  const fromParent = parentOk;
  const cname = community.name ? ` *${community.name}*` : '';
  if (removed.length) {
    L.push(`🚫 *Superban*: ${who} foi removido(a) de ${subRemoved.length} grupo${subRemoved.length === 1 ? '' : 's'} da comunidade${cname}${fromParent ? ' e da própria comunidade' : ''}.`);
    if (subRemoved.length) L.push(subRemoved.map((l) => `• ${l}`).join('\n'));
  } else if (fromParent) {
    L.push(`🚫 *Superban*: tirei ${who} da comunidade${cname}.`);
  } else if (!botNotAdmin.size && !failed.length && !targetAdmin.length) {
    L.push(`🤷 Não achei ${who} em nenhum grupo da comunidade que eu enxergo.`);
  } else {
    L.push(`🛡️ Não consegui remover ${who} de nenhum grupo da comunidade sozinho.`);
  }
  if (botNotAdmin.size) L.push('', '⚠️ Não sou admin destes grupos, então não pude remover (me promovam a admin deles ou da comunidade e mandem #superban de novo, ou removam pelo WhatsApp):', [...botNotAdmin.values()].map((l) => `• ${l}`).join('\n'));
  if (failed.length) L.push('', '⚠️ Tentei, mas o WhatsApp não removeu destes (admins, removam pelo WhatsApp, por favor):', failed.map((l) => `• ${l}`).join('\n'));
  if (targetAdmin.length) L.push('', '⚠️ A pessoa é admin destes grupos, então não mexi:', targetAdmin.map((l) => `• ${l}`).join('\n'));
  if (botNotAdmin.size || failed.length || (!removed.length && t.phone)) {
    if (t.phone) L.push('', `Número: ${prettyPhone(t.phone)}`);
  }
  L.push(
    '',
    fromParent
      ? 'Como sou admin da comunidade, o WhatsApp tira a pessoa também dos grupos em que eu não estou. Confiram por lá, por garantia.'
      : 'Grupos da comunidade em que eu não estou não aparecem para mim: confiram por lá. (Se eu for admin da comunidade, consigo tirar de todos.)',
  );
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
