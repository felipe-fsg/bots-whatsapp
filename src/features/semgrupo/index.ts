import type { BotContext, BotModule, CommunityGroups, GroupMember, InboundMessage } from '../../core/types.js';
import { digits, samePhone } from '../../core/phone.js';
import { prettyPhone } from '../boasvindas/index.js';
import { adminOnly } from '../admins/index.js';
import { removeFrom } from '../superban/index.js';

/**
 * #semgrupo e #removersemgrupo (grupos sociais, só admins): quem está na Comunidade do WhatsApp mas não entrou
 * em nenhum grupo dela. Todo membro da comunidade está no grupo de avisos; quem não aparece em nenhum outro grupo
 * da comunidade é "sem grupo". O bot só enxerga os grupos em que o número dele está, então a lista só vale se ele
 * estiver em todos os grupos da comunidade. A remoção tira a pessoa da comunidade e pede #sim antes.
 */

const LIST = /^[#!]sem\s*grupos?\s*$/iu;
const REMOVE = /^[#!]remover\s*sem\s*grupos?\s*$/iu;
const ANSWER = /^[#!](sim|n[aã]o)\s*$/iu;
const TIMEOUT_MIN = 10;

interface Person {
  jid: string;
  phone: string;
  lid: string;
  label: string;
}

interface Scan {
  community: CommunityGroups;
  groups: string[];
  out: Person[];
  unknown: Person[];
  communityAdmin: boolean;
}

const pending = new Map<string, { by: string; at: number; people: Person[] }>();

/** Telefone de verdade (no grupo que só mostra LID, o "telefone" é o próprio LID). */
function realPhone(m: GroupMember): string {
  const p = digits(m.phone);
  if (p.length < 10 || m.jid.endsWith('@lid') || (m.lid && digits(m.lid) === p)) return '';
  return p;
}

function lidOf(m: GroupMember): string {
  return digits(m.lid ?? (m.jid.endsWith('@lid') ? m.jid : ''));
}

async function scan(ctx: BotContext, chatJid: string): Promise<Scan | string> {
  if (typeof ctx.wa.communityGroups !== 'function') return '🤔 Por aqui não consigo ver os grupos da comunidade.';
  const community = await ctx.wa.communityGroups(chatJid);
  if (!community) return '🏘️ Este grupo *não faz parte* de uma Comunidade do WhatsApp (ou o WhatsApp não informou).';
  const announce = community.groups.find((g) => g.isAnnounce);
  if (!announce || !announce.members.length) {
    return '🤔 Não consegui ver os membros do grupo de avisos da comunidade (é por ele que sei quem está na comunidade). O número do bot precisa estar na comunidade.';
  }
  const [conn] = await ctx.sql<{ own_phone: string | null }[]>`select own_phone from wa_connections where id = ${ctx.bot.connectionId}`;
  const me = conn?.own_phone ?? '';
  const isBot = (m: GroupMember) => !!me && !!realPhone(m) && samePhone(realPhone(m), me);
  const communityAdmin = community.groups.some((g) => (g.isParent || g.isAnnounce) && g.members.some((m) => isBot(m) && m.admin));

  // LID <-> telefone: o que já aprendemos e o que as listas dos grupos mostram juntos
  const lidToPhone = new Map<string, string>();
  const rows = await ctx.sql<{ lid: string; phone: string }[]>`select lid, phone from wa_contacts where connection_id = ${ctx.bot.connectionId}`;
  for (const r of rows) if (digits(r.phone) !== digits(r.lid)) lidToPhone.set(digits(r.lid), digits(r.phone));
  for (const g of community.groups) for (const m of g.members) if (lidOf(m) && realPhone(m)) lidToPhone.set(lidOf(m), realPhone(m));

  const others = community.groups.filter((g) => !g.isParent && !g.isAnnounce);
  const inGroup = new Set<string>();
  for (const g of others) {
    for (const m of g.members) {
      const lid = lidOf(m);
      const phone = realPhone(m) || (lid ? lidToPhone.get(lid) ?? '' : '');
      if (phone) inGroup.add(`p${phone.slice(-11)}`);
      if (lid) inGroup.add(`l${lid}`);
    }
  }

  const out: Person[] = [];
  const unknown: Person[] = [];
  for (const m of announce.members) {
    if (isBot(m) || m.admin) continue;
    const lid = lidOf(m);
    const phone = realPhone(m) || (lid ? lidToPhone.get(lid) ?? '' : '');
    if (phone && (await ctx.isAdmin(phone))) continue;
    if ((phone && inGroup.has(`p${phone.slice(-11)}`)) || (lid && inGroup.has(`l${lid}`))) continue;
    const name = (phone ? await ctx.nameOf(phone) : '') || m.name || '';
    const label = name ? `*${name}*${phone ? ` (${prettyPhone(phone)})` : ''}` : phone ? prettyPhone(phone) : `número escondido (final ${lid.slice(-4)})`;
    const person = { jid: m.jid, phone, lid, label };
    // só com o LID e sem saber o telefone: pode estar num grupo que mostra só o telefone. Não dá para afirmar.
    if (!phone && others.some((g) => g.members.some((x) => realPhone(x) && !lidOf(x)))) unknown.push(person);
    else out.push(person);
  }
  return { community, groups: others.map((g) => (g.name ? `*${g.name}*` : 'um grupo sem nome')), out, unknown, communityAdmin };
}

function report(s: Scan): string[] {
  const name = s.community.name ? ` *${s.community.name}*` : '';
  const L = [
    s.out.length
      ? `🏘️ *Na comunidade${name}, mas em nenhum grupo* (${s.out.length}):\n${s.out.map((p) => `• ${p.label}`).join('\n')}`
      : `🏘️ Todo mundo da comunidade${name} está em pelo menos um grupo. 🎉`,
  ];
  if (s.unknown.length) {
    L.push('', `❔ Não consegui conferir (${s.unknown.length}), porque o WhatsApp só mostra o código escondido dessas pessoas. Não entram na remoção:`, s.unknown.map((p) => `• ${p.label}`).join('\n'));
  }
  L.push(
    '',
    `Conferi ${s.groups.length} grupo${s.groups.length === 1 ? '' : 's'}: ${s.groups.join(', ') || 'nenhum'}. Admins e o próprio bot ficam de fora.`,
    '⚠️ Só enxergo os grupos em que o número do bot está. Se a comunidade tem outro grupo, quem está só nele aparece aqui por engano: coloquem o bot nele antes de remover.',
  );
  return L;
}

async function list(ctx: BotContext, msg: InboundMessage): Promise<void> {
  const s = await scan(ctx, msg.chatJid);
  if (typeof s === 'string') return ctx.reply(s);
  const L = report(s);
  if (s.out.length) L.push('', 'Para tirar essas pessoas da comunidade: #removersemgrupo');
  await ctx.reply(L.join('\n'));
}

async function askRemove(ctx: BotContext, msg: InboundMessage): Promise<void> {
  const s = await scan(ctx, msg.chatJid);
  if (typeof s === 'string') return ctx.reply(s);
  if (!s.out.length) return ctx.reply(report(s).join('\n'));
  if (!s.communityAdmin) {
    return ctx.reply([...report(s), '', '🛡️ Para tirar da comunidade, o número do bot precisa ser *admin da comunidade*. Promovam o bot e mandem #removersemgrupo de novo.'].join('\n'));
  }
  pending.set(ctx.bot.id, { by: msg.senderPhone, at: ctx.now().getTime(), people: s.out });
  await ctx.reply(
    [...report(s), '', `🚨 Vou tirar essas ${s.out.length} pessoa(s) da comunidade. Confirma? Responda #sim para remover ou #não para cancelar (vale por ${TIMEOUT_MIN} minutos).`].join('\n'),
  );
}

async function answer(ctx: BotContext, msg: InboundMessage, yes: boolean): Promise<boolean> {
  const p = pending.get(ctx.bot.id);
  if (!p) return false;
  if (ctx.now().getTime() - p.at > TIMEOUT_MIN * 60_000) {
    pending.delete(ctx.bot.id);
    return false; // caducou: deixa o #sim / #não para outras funções
  }
  if (!samePhone(p.by, msg.senderPhone)) {
    await ctx.reply('🛡️ Só o admin que mandou o #removersemgrupo pode confirmar.');
    return true;
  }
  pending.delete(ctx.bot.id);
  if (!yes) {
    await ctx.reply('👍 Remoção cancelada. Ninguém saiu da comunidade.');
    return true;
  }
  const community = await ctx.wa.communityGroups!(msg.chatJid);
  if (!community) {
    await ctx.reply('🤔 Não consegui consultar a comunidade agora. Ninguém saiu; tente de novo daqui a pouco.');
    return true;
  }
  const announce = community.groups.find((g) => g.isAnnounce);
  const asked: Person[] = [];
  const refused: Person[] = [];
  for (const person of p.people) {
    const ids = [...new Set([person.phone ? `${person.phone}@s.whatsapp.net` : '', person.lid ? `${person.lid}@lid` : '', person.jid].filter(Boolean))];
    let ok = await removeFrom(ctx, community.parentJid, ids);
    if (!ok && announce) ok = await removeFrom(ctx, announce.jid, ids);
    (ok ? asked : refused).push(person);
  }
  // confere numa lista nova (a AvisaAPI às vezes diz que tirou sem tirar); uma consulta só
  let still: Person[] = [];
  try {
    const after = await ctx.wa.communityGroups!(msg.chatJid, true);
    const members = after?.groups.find((g) => g.isAnnounce)?.members ?? [];
    still = asked.filter((x) => members.some((m) => (x.phone && realPhone(m) && samePhone(realPhone(m), x.phone)) || (x.lid && lidOf(m) === x.lid)));
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'semgrupo: não consegui conferir as remoções');
  }
  const removed = asked.filter((x) => !still.includes(x));
  ctx.log.info({ removidos: removed.length, recusados: refused.length, continuam: still.length }, 'semgrupo: remoção');
  const failed = [...refused, ...still];
  const L = [`🧹 Tirei ${removed.length} pessoa(s) da comunidade.`];
  if (removed.length) L.push(removed.map((x) => `• ${x.label}`).join('\n'));
  if (failed.length) L.push('', '⚠️ O WhatsApp não tirou estas (admins, removam pela comunidade, por favor):', failed.map((x) => `• ${x.label}`).join('\n'));
  await ctx.reply(L.join('\n'));
  return true;
}

export const semgrupo: BotModule = {
  id: 'semgrupo',
  async handle(ctx, msg) {
    if (msg.type !== 'text') return false;
    const t = msg.text.trim();
    const a = ANSWER.exec(t);
    if (a) return answer(ctx, msg, a[1]!.toLowerCase() === 'sim');
    const isList = LIST.test(t);
    if (!isList && !REMOVE.test(t)) return false;
    if (!(await ctx.isAdmin(msg.senderPhone))) {
      await ctx.reply(adminOnly(isList ? 'ver quem está na comunidade sem grupo' : 'tirar pessoas da comunidade'));
      return true;
    }
    try {
      if (isList) await list(ctx, msg);
      else await askRemove(ctx, msg);
    } catch (err) {
      ctx.log.warn({ err: String(err) }, 'semgrupo: falhou a consulta da comunidade');
      await ctx.reply('🤔 Não consegui consultar os grupos no WhatsApp agora. Tente de novo em alguns minutos.');
    }
    return true;
  },
};
