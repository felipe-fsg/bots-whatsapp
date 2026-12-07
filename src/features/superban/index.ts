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
  /** Dígitos dos LIDs conhecidos da pessoa (o grupo de avisos da comunidade costuma mostrar só o LID). */
  lids: string[];
  jid: string;
}

const COMMAND = /^[#!]super\s*ban(?![\p{L}\p{N}])/iu;

async function ownPhone(ctx: BotContext): Promise<string> {
  const [conn] = await ctx.sql<{ own_phone: string | null }[]>`select own_phone from wa_connections where id = ${ctx.bot.connectionId}`;
  return conn?.own_phone ?? '';
}

/**
 * Número digitado depois do comando (ex.: #superban 11 99999-8888, +55 (11) 99999-8888, 5511999998888).
 * Assim dá para usar no grupo dos admins, sem citar a pessoa onde todo mundo vê.
 */
export function typedJid(text: string): string | undefined {
  const rest = text.trim().replace(COMMAND, '');
  let n = digits(rest).replace(/^0+/, '');
  if (n.length < 10 || n.length > 15) return undefined;
  if (n.length <= 11) n = `55${n}`;
  return `${n}@s.whatsapp.net`;
}

async function target(ctx: BotContext, msg: InboundMessage): Promise<Target | null> {
  const jid = msg.quoted?.participant ?? msg.mentions[0] ?? typedJid(msg.text);
  if (!jid) return null;
  const phone = jid.endsWith('@s.whatsapp.net') ? digits(jid) : await ctx.contacts.phoneOf(jid, msg.chatJid).catch(() => '');
  const lids = jid.endsWith('@lid') ? [digits(jid)] : [];
  if (phone) {
    const known = await ctx.sql<{ lid: string }[]>`select lid from wa_contacts where connection_id = ${ctx.bot.connectionId} and right(phone, 8) = ${phone.slice(-8)}`.catch(() => []);
    for (const k of known) if (!lids.includes(digits(k.lid))) lids.push(digits(k.lid));
  }
  return { jid, phone, lids };
}

/** Aprende os LIDs da pessoa nas listas dos grupos em que ela aparece com telefone e LID. */
function learnLids(t: Target, community: CommunityGroups): void {
  for (const g of community.groups) {
    for (const m of g.members) {
      if (m.lid && t.phone && m.phone && samePhone(m.phone, t.phone) && !t.lids.includes(digits(m.lid))) t.lids.push(digits(m.lid));
    }
  }
}

function isTarget(m: GroupMember, t: Target): boolean {
  if (t.phone && m.phone && samePhone(m.phone, t.phone)) return true;
  const ids = new Set([...t.lids, digits(t.jid)].filter(Boolean));
  return [m.jid, m.lid ?? ''].some((v) => v && ids.has(digits(v)));
}

/** Telefone primeiro (é o que o #ban usa e funciona), depois o LID / jid que o grupo mostra. */
function removeIds(m: GroupMember, t: Target): string[] {
  const list = [
    t.phone ? `${t.phone}@s.whatsapp.net` : '',
    m.phone && !m.jid.endsWith('@lid') ? `${digits(m.phone)}@s.whatsapp.net` : '',
    m.lid ?? '',
    m.jid,
    ...t.lids.map((l) => `${l}@lid`),
  ];
  return [...new Set(list.filter(Boolean).map((j) => j.replace(/:\d+(?=@)/, '')))];
}

export async function removeFrom(ctx: BotContext, chatJid: string, ids: string[]): Promise<boolean> {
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

interface BanResult {
  t: Target;
  who: string;
  /** jid do grupo -> nome, onde o WhatsApp aceitou a remoção (falta conferir) */
  tried: Map<string, string>;
  removed: string[];
  botNotAdmin: Map<string, string>;
  failed: string[];
  targetAdmin: string[];
  unverified: string[];
  parentOk: boolean;
}

async function loadCommunity(ctx: BotContext, chatJid: string): Promise<CommunityGroups | string> {
  if (typeof ctx.wa.communityGroups !== 'function' || !ctx.wa.removeParticipant) {
    return '🤔 Por aqui não consigo ver os grupos da comunidade. Use #ban em cada grupo.';
  }
  try {
    const c = await ctx.wa.communityGroups(chatJid);
    if (c) return c;
    return '🏘️ Este grupo *não faz parte* de uma Comunidade do WhatsApp (ou o WhatsApp não informou). Para tirar só daqui, use #ban. Para usar o #superban pelo grupo dos admins, esse grupo precisa estar dentro da mesma comunidade.';
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'superban: falhou a lista de grupos');
    return '🤔 Não consegui consultar os grupos no WhatsApp agora. Tente de novo em alguns minutos (ou use #ban aqui).';
  }
}

/** Motivo para não banir (o próprio bot, admin do bot), ou null se pode. */
async function blocked(ctx: BotContext, t: Target, me: string): Promise<string | null> {
  if (t.phone && me && samePhone(t.phone, me)) return 'é o próprio bot';
  if (t.phone && (await ctx.isAdmin(t.phone))) return 'é admin do bot (use #demover antes, se for o caso)';
  return null;
}

/** Tira a pessoa dos grupos da comunidade (sem conferir: veja verify). */
async function banOne(ctx: BotContext, t: Target, community: CommunityGroups, me: string): Promise<BanResult> {
  learnLids(t, community);
  const r: BanResult = {
    t,
    who: t.phone ? `*${(await ctx.nameOf(t.phone)) || prettyPhone(t.phone)}*` : 'essa pessoa',
    tried: new Map(),
    removed: [],
    botNotAdmin: new Map(),
    failed: [],
    targetAdmin: [],
    unverified: [],
    parentOk: false,
  };
  const isBot = (m: GroupMember) => !!me && !!m.phone && samePhone(m.phone, me);
  // admin da comunidade = admin da própria comunidade ou do grupo de avisos (o WhatsApp põe os mesmos admins nos dois)
  const communityAdmin = community.groups.some((g) => (g.isParent || g.isAnnounce) && g.members.some((m) => isBot(m) && m.admin));
  // o grupo de avisos vai depois da comunidade (tirar da comunidade pode já tirar de lá)
  for (const g of community.groups.filter((x) => !x.isParent && !x.isAnnounce)) {
    const member = g.members.find((m) => isTarget(m, t));
    if (!member) continue;
    const label = groupLabel(g);
    if (!g.members.find(isBot)?.admin) {
      r.botNotAdmin.set(g.jid, label);
      continue;
    }
    if (member.admin) {
      r.targetAdmin.push(label);
      continue;
    }
    if (await removeFrom(ctx, g.jid, removeIds(member, t))) r.tried.set(g.jid, label);
    else r.failed.push(label);
  }
  // Sendo admin da comunidade, tira também da comunidade: o WhatsApp tira a pessoa da comunidade e de todos os grupos
  // dela, inclusive os em que o bot não está ou não é admin.
  if (communityAdmin) {
    const parent = community.groups.find((g) => g.isParent);
    const member = parent?.members.find((m) => isTarget(m, t)) ?? { jid: t.jid, phone: t.phone };
    r.parentOk = await removeFrom(ctx, community.parentJid, removeIds(member, t));
  }
  // Grupo de avisos: o WhatsApp nem sempre tira de lá junto com a comunidade, então tira direto. Lá a lista costuma
  // mostrar só o LID; se a pessoa não aparecer, tenta mesmo assim (a conferência diz se saiu).
  const announce = community.groups.find((g) => g.isAnnounce);
  if (announce && (communityAdmin || announce.members.find(isBot)?.admin)) {
    const label = groupLabel(announce);
    const member = announce.members.find((m) => isTarget(m, t));
    if (member?.admin) r.targetAdmin.push(label);
    else if (member || t.phone || t.lids.length) {
      const ok = await removeFrom(ctx, announce.jid, removeIds(member ?? { jid: t.jid, phone: t.phone }, t));
      if (ok && member) r.tried.set(announce.jid, label);
      else if (ok) r.unverified.push(label);
      else if (member) r.failed.push(label);
      else ctx.log.info({ grupo: announce.jid }, 'superban: pessoa não aparece no grupo de avisos e a remoção lá foi recusada');
    }
  } else if (announce?.members.some((m) => isTarget(m, t))) r.botNotAdmin.set(announce.jid, groupLabel(announce));
  return r;
}

/** Confere numa lista nova (a AvisaAPI às vezes diz que tirou sem tirar). Uma consulta só para todos, para não levar 429. */
async function verify(ctx: BotContext, chatJid: string, results: BanResult[]): Promise<void> {
  if (!results.some((r) => r.tried.size || r.parentOk)) return;
  let after: CommunityGroups | null = null;
  try {
    after = await ctx.wa.communityGroups!(chatJid, true);
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'superban: não consegui conferir as remoções');
  }
  for (const r of results) {
    const gone = (jid: string) => {
      const g = after?.groups.find((x) => x.jid === jid);
      return g ? !g.members.some((m) => isTarget(m, r.t)) : !!after; // grupo sumiu da lista: a pessoa saiu (ou o bot)
    };
    for (const [jid, label] of r.tried) {
      if (gone(jid) || !after) r.removed.push(label);
      else r.failed.push(label);
    }
    if (r.parentOk && after) {
      for (const [jid, label] of [...r.botNotAdmin]) {
        if (gone(jid)) {
          r.removed.push(label);
          r.botNotAdmin.delete(jid);
        }
      }
    }
    ctx.log.info({ alvo: r.t.phone || r.t.jid, removidos: r.removed.length, semAdmin: r.botNotAdmin.size, comunidade: r.parentOk, falhas: r.failed.length }, 'superban');
  }
}

function describe(r: BanResult, community: CommunityGroups, full: boolean): string[] {
  const L: string[] = [];
  const cname = community.name ? ` *${community.name}*` : '';
  const n = r.removed.length;
  if (n) {
    L.push(`🚫 ${full ? '*Superban*: ' : ''}${r.who} foi removido(a) de ${n} grupo${n === 1 ? '' : 's'} da comunidade${full ? cname : ''}${r.parentOk ? ' e da própria comunidade' : ''}${full ? '.' : ''}`);
    if (full) L.push(r.removed.map((l) => `• ${l}`).join('\n'));
  } else if (r.parentOk) {
    L.push(`🚫 ${full ? '*Superban*: tirei' : 'Tirei'} ${r.who} da comunidade${full ? `${cname}.` : ''}`);
  } else if (!r.botNotAdmin.size && !r.failed.length && !r.targetAdmin.length) {
    L.push(`🤷 Não achei ${r.who} em nenhum grupo da comunidade que eu enxergo.`);
  } else {
    L.push(`🛡️ Não consegui remover ${r.who} de nenhum grupo da comunidade sozinho.`);
  }
  const sub = (title: string, items: string[]) => {
    if (!items.length) return;
    if (full) L.push('', title, items.map((l) => `• ${l}`).join('\n'));
    else L.push(`   ${title} ${items.join(', ')}`);
  };
  sub(full ? '⚠️ Não sou admin destes grupos, então não pude remover (me promovam a admin deles ou da comunidade e mandem #superban de novo, ou removam pelo WhatsApp):' : '⚠️ não sou admin:', [...r.botNotAdmin.values()]);
  sub(full ? '⚠️ Tentei, mas o WhatsApp não removeu destes (admins, removam pelo WhatsApp, por favor):' : '⚠️ o WhatsApp não removeu:', r.failed);
  if (r.unverified.length && full) L.push('', `ℹ️ Pedi ao WhatsApp para tirar também d${r.unverified.join(', ')}, mas lá a lista não mostra a pessoa, então não consigo conferir.`);
  sub(full ? '⚠️ A pessoa é admin destes grupos, então não mexi:' : '⚠️ é admin em:', r.targetAdmin);
  if (full && (r.botNotAdmin.size || r.failed.length || !n) && r.t.phone) L.push('', `Número: ${prettyPhone(r.t.phone)}`);
  return L;
}

function footer(parentOk: boolean): string {
  return parentOk
    ? 'Como sou admin da comunidade, o WhatsApp tira a pessoa também dos grupos em que eu não estou. Confiram por lá, por garantia.'
    : 'Grupos da comunidade em que eu não estou não aparecem para mim: confiram por lá. (Se eu for admin da comunidade, consigo tirar de todos.)';
}

async function targetFromPhone(ctx: BotContext, phone: string): Promise<Target> {
  const lids: string[] = [];
  const known = await ctx.sql<{ lid: string }[]>`select lid from wa_contacts where connection_id = ${ctx.bot.connectionId} and right(phone, 8) = ${phone.slice(-8)}`.catch(() => []);
  for (const k of known) if (!lids.includes(digits(k.lid))) lids.push(digits(k.lid));
  return { jid: `${phone}@s.whatsapp.net`, phone, lids };
}

/** Números (+55 11 91234-5678 e parecidos) numa mensagem do bot, como a lista do #semgrupo. */
export function phonesInText(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\+\d[\d\s().-]{8,18}\d/g)) {
    const n = digits(m[0]);
    if (n.length >= 12 && n.length <= 15 && !out.includes(n)) out.push(n);
  }
  return out;
}

const BATCH_TIMEOUT_MIN = 10;
const batchPending = new Map<string, { by: string; at: number; phones: string[] }>();

async function askBatch(ctx: BotContext, msg: InboundMessage, phones: string[]): Promise<void> {
  batchPending.set(ctx.bot.id, { by: msg.senderPhone, at: ctx.now().getTime(), phones });
  const labels = await Promise.all(phones.map(async (p) => `• ${(await ctx.nameOf(p)) ? `*${await ctx.nameOf(p)}* (${prettyPhone(p)})` : prettyPhone(p)}`));
  await ctx.reply(
    [
      `🚨 *Superban em ${phones.length} pessoa(s)* da mensagem que você respondeu:`,
      labels.join('\n'),
      '',
      `Cada uma sai de todos os grupos da comunidade. Confirma? Responda #sim para banir ou #não para cancelar (vale por ${BATCH_TIMEOUT_MIN} minutos).`,
    ].join('\n'),
  );
}

async function answerBatch(ctx: BotContext, msg: InboundMessage, yes: boolean): Promise<boolean> {
  const p = batchPending.get(ctx.bot.id);
  if (!p) return false;
  if (ctx.now().getTime() - p.at > BATCH_TIMEOUT_MIN * 60_000) {
    batchPending.delete(ctx.bot.id);
    return false; // caducou: deixa o #sim / #não para outras funções
  }
  if (!samePhone(p.by, msg.senderPhone)) {
    await ctx.reply('🛡️ Só o admin que mandou o #superban pode confirmar.');
    return true;
  }
  batchPending.delete(ctx.bot.id);
  if (!yes) {
    await ctx.reply('👍 Superban cancelado. Ninguém saiu.');
    return true;
  }
  const community = await loadCommunity(ctx, msg.chatJid);
  if (typeof community === 'string') {
    await ctx.reply(community);
    return true;
  }
  const me = await ownPhone(ctx);
  const results: BanResult[] = [];
  const skipped: string[] = [];
  for (const phone of p.phones) {
    const t = await targetFromPhone(ctx, phone);
    const why = await blocked(ctx, t, me);
    if (why) skipped.push(`• ${prettyPhone(phone)}: ${why}`);
    else results.push(await banOne(ctx, t, community, me));
  }
  await verify(ctx, msg.chatJid, results);
  const cname = community.name ? ` *${community.name}*` : '';
  const L = [`🚫 *Superban* na comunidade${cname}:`, ...results.flatMap((r) => describe(r, community, false))];
  if (skipped.length) L.push('', 'Não mexi:', ...skipped);
  L.push('', footer(results.some((r) => r.parentOk)));
  await ctx.reply(L.join('\n'));
  return true;
}

async function superban(ctx: BotContext, msg: InboundMessage): Promise<void> {
  const me = await ownPhone(ctx);
  // respondendo a uma mensagem do próprio bot com números (ex.: a lista do #semgrupo): superban em todos, com #sim
  const q = msg.quoted;
  let quotedBot = false;
  if (q?.participant && !typedJid(msg.text)) {
    const qPhone = q.participant.endsWith('@s.whatsapp.net') ? digits(q.participant) : await ctx.contacts.phoneOf(q.participant, msg.chatJid).catch(() => '');
    // em grupo que só mostra LID nem sempre dá para saber o número do bot: a lista do #semgrupo se reconhece pelo texto
    quotedBot = (!!me && !!qPhone && samePhone(qPhone, me)) || /mas em nenhum grupo\*/.test(q.text ?? '');
  }
  if (quotedBot) {
    const phones = phonesInText(msg.quoted?.text ?? '').filter((p) => !samePhone(p, me));
    if (phones.length) return askBatch(ctx, msg, phones);
  }
  const t = await target(ctx, msg);
  if (!t) return ctx.reply('🚫 Use #superban *respondendo* (citando) a mensagem de quem vai sair de todos os grupos da comunidade, marcando a pessoa com @ ou com o número dela (ex.: #superban 11 99999-8888). Com o número, dá para mandar no grupo dos admins, sem expor a pessoa. Respondendo à lista do #semgrupo, bane todos os números dela.');
  if (t.phone && me && samePhone(t.phone, me)) return ctx.reply('🚫 Não posso tirar a mim mesmo dos grupos. 😅');
  if (t.phone && (await ctx.isAdmin(t.phone))) return ctx.reply('🚫 Essa pessoa é admin do bot. Use #demover antes, se for o caso.');
  const community = await loadCommunity(ctx, msg.chatJid);
  if (typeof community === 'string') return ctx.reply(community);
  const r = await banOne(ctx, t, community, me);
  await verify(ctx, msg.chatJid, [r]);
  await ctx.reply([...describe(r, community, true), '', footer(r.parentOk)].join('\n'));
}

/** #superban: só admins; só em grupos sociais (não entra na lista de funções dos módulos profissionais). */
export const superbanFeature: BotModule = {
  id: 'superban',
  async handle(ctx, msg) {
    if (msg.type !== 'text') return false;
    const answer = /^[#!](sim|n[aã]o)\s*$/iu.exec(msg.text.trim());
    if (answer) return answerBatch(ctx, msg, answer[1]!.toLowerCase() === 'sim');
    if (!COMMAND.test(msg.text.trim())) return false;
    if (!(await ctx.isAdmin(msg.senderPhone))) {
      await ctx.reply(adminOnly('tirar pessoas de todos os grupos da comunidade'));
      return true;
    }
    await superban(ctx, msg);
    return true;
  },
};
