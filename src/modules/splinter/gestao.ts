/**
 * Gestão da competição fitness pelos admins, direto no grupo:
 * #inscrever @pessoa, #remover @pessoa, #iniciarcompeticao data dias, #prorrogar dias e #facão N.
 * Quem sai (#remover / #facão) só fica inativo: check-ins e pontos continuam guardados e a
 * pessoa volta com #inscrever @pessoa.
 */
import { DateTime } from 'luxon';
import type { BotContext, InboundMessage } from '../../core/types.js';
import { samePhone } from '../../core/phone.js';
import { br, local, localDay } from '../../core/time.js';
import type { SplinterRepo } from './repo.js';
import { displayName, type Challenge, type Participant } from './types.js';
import { OPEN_DEFAULT_RULES, OPEN_DEFAULT_SETTINGS } from './aberta.js';
import * as M from './messages.js';

const MAX_DAYS = 366;
/** Depois disso sem #sim, o pedido de #facão caduca. */
export const FACAO_TIMEOUT_MIN = 5;

const INSCREVER_USO =
  '⚠️ Para inscrever, marque a pessoa: *#inscrever @pessoa* (pode marcar várias). Para pôr outro nome no ranking: #inscrever @pessoa Nome Sobrenome. Também dá para responder à mensagem da pessoa com #inscrever Nome.';

/** Pessoas marcadas com @ (ou, sem marcação, o autor da mensagem respondida), já com o telefone. */
async function targets(ctx: BotContext, msg: InboundMessage): Promise<{ phone: string; jid: string }[]> {
  const jids = msg.mentions.length ? msg.mentions : msg.quoted?.participant ? [msg.quoted.participant] : [];
  const out: { phone: string; jid: string }[] = [];
  for (const jid of jids) {
    const phone = await ctx.contacts.phoneOf(jid, msg.chatJid);
    if (!out.some((o) => o.jid === jid)) out.push({ phone, jid });
  }
  return out;
}

const label = (t: { phone: string; jid: string }) => (t.phone ? `+${t.phone}` : 'uma pessoa marcada (o WhatsApp escondeu o número)');

/** #inscrever @pessoa [Nome] - ou, como antes, respondendo à mensagem da pessoa com #inscrever [Nome]. */
export async function enroll(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage, typedName: string) {
  const typed = typedName.replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!msg.mentions.length) {
    // jeito antigo: resposta à mensagem da pessoa, nome digitado ou o texto da mensagem dela
    const name = (typed || msg.quoted?.text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const phone = msg.quoted ? await ctx.contacts.phoneOf(msg.quoted.participant, msg.chatJid) : '';
    if (name.length < 2 || phone.length < 10) return ctx.reply(INSCREVER_USO);
    await repo.upsertParticipant(ch.id, phone, name);
    return ctx.reply(welcome([name], ch));
  }

  const people = await targets(ctx, msg);
  const done: string[] = [];
  const already: string[] = [];
  const failed: string[] = [];
  for (const t of people) {
    if (t.phone.length < 10) {
      failed.push(label(t));
      continue;
    }
    const existing = await repo.participantByPhone(ch.id, t.phone);
    if (existing?.active && !(typed && people.length === 1)) {
      already.push(displayName(existing));
      continue;
    }
    const name =
      (people.length === 1 && typed) ||
      existing?.ranking_name ||
      existing?.name ||
      (await ctx.nameOf(t.phone)) ||
      `Participante ${t.phone.slice(-4)}`;
    await repo.upsertParticipant(ch.id, t.phone, name.replace(/\s+/g, ' ').trim().slice(0, 60));
    done.push(name);
  }
  const L: string[] = [];
  if (done.length) L.push(welcome(done, ch));
  if (already.length) L.push(`ℹ️ Já ${already.length > 1 ? 'estavam inscritos' : 'estava inscrito(a)'}: ${already.join(', ')}.`);
  if (failed.length) L.push(`⚠️ Não consegui ver o número de: ${failed.join(', ')}. Tente responder a uma mensagem da pessoa com #inscrever Nome.`);
  return ctx.reply(L.join('\n') || INSCREVER_USO);
}

function welcome(names: string[], ch: Challenge): string {
  const who = names.map((n) => `*${n}*`).join(', ');
  return names.length > 1
    ? `🐀 Sejam bem-vindos ao dojô, ${who}! Inscrição no ${ch.name} feita. Mandem #regras para saber como pontuar.`
    : `🐀 Seja bem-vindo ao dojô, ${who}! Sua inscrição no ${ch.name} está feita. Mande #regras para saber como pontuar.`;
}

/** #remover @pessoa: tira da competição (fica inativo, os pontos ficam guardados). */
export async function remove(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage) {
  const people = await targets(ctx, msg);
  if (!people.length) return ctx.reply('⚠️ Marque quem sai da competição: *#remover @pessoa* (pode marcar várias).');
  const out: Participant[] = [];
  const notIn: string[] = [];
  for (const t of people) {
    const p = t.phone.length >= 8 ? await repo.participantByPhone(ch.id, t.phone) : null;
    if (p?.active && !out.some((o) => o.id === p.id)) out.push(p);
    else if (!p?.active) notIn.push(p ? displayName(p) : label(t));
  }
  await repo.leave(out.map((p) => p.id), 'removido');
  const L: string[] = [];
  if (out.length) {
    L.push(`🚪 ${out.map((p) => `*${displayName(p)}*`).join(', ')} ${out.length > 1 ? 'saíram' : 'saiu'} do ${ch.name}.`);
    L.push('O histórico fica guardado. Para voltar: #inscrever @pessoa');
  }
  if (notIn.length) L.push(`ℹ️ Não ${notIn.length > 1 ? 'estavam' : 'estava'} na competição: ${notIn.join(', ')}.`);
  return ctx.reply(L.join('\n'));
}

/**
 * Lê "10/12 30", "10/12/2026 30 dias", "hoje 30", "amanhã 15". Sem ano, vale a próxima vez que a
 * data chegar (hoje ou depois). Devolve a mensagem de erro em texto se não entender.
 */
export function parseStart(args: string, today: string): { start: string; days: number } | string {
  const t = args.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const now = DateTime.fromISO(today);
  let start: DateTime | null = null;
  let rest = t;
  const d = /(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?/.exec(t);
  if (d) {
    rest = t.replace(d[0], ' ');
    const year = d[3] ? (d[3].length === 2 ? 2000 + Number(d[3]) : Number(d[3])) : now.year;
    start = DateTime.fromObject({ year, month: Number(d[2]), day: Number(d[1]) });
    if (!start.isValid) return `⚠️ A data ${d[0]} não existe.`;
    if (!d[3] && start < now) start = start.plus({ years: 1 });
    if (start < now) return `⚠️ A data ${br(start.toISODate()!)} já passou. A competição precisa começar hoje ou depois.`;
  } else if (/\bhoje\b/.test(t)) {
    start = now;
    rest = t.replace(/\bhoje\b/, ' ');
  } else if (/\bamanha\b/.test(t)) {
    start = now.plus({ days: 1 });
    rest = t.replace(/\bamanha\b/, ' ');
  }
  const n = /\d+/.exec(rest);
  if (!start || !n) return '';
  const days = Number(n[0]);
  if (days < 1 || days > MAX_DAYS) return `⚠️ O número de dias precisa ser de 1 a ${MAX_DAYS}.`;
  return { start: start.toISODate()!, days };
}

/** #iniciarcompeticao data dias: marca a competição nova. Começa na hora se a data for hoje. */
export async function startCompetition(ctx: BotContext, repo: SplinterRepo, msg: InboundMessage, args: string) {
  if (!(await ctx.isAdmin(msg.senderPhone))) return ctx.reply(M.onlyAdmin('iniciar uma competição'));
  const today = localDay(ctx.now(), ctx.timezone);
  const parsed = parseStart(args, today);
  if (typeof parsed === 'string') {
    return ctx.reply(
      `${parsed ? `${parsed}\n` : ''}Use: *#iniciarcompeticao data número de dias*. Ex.: #iniciarcompeticao 10/12 30 (começa em 10/12 e dura 30 dias). Também vale "hoje" ou "amanhã" no lugar da data.`,
    );
  }
  const endsOn = DateTime.fromISO(parsed.start).plus({ days: parsed.days - 1 }).toISODate()!;

  const active = await repo.activeChallenge(ctx.bot.id);
  if (active && !active.open_mode && active.ends_on >= parsed.start) {
    return ctx.reply(
      `⚠️ A competição *${active.name}* vai até ${br(active.ends_on)}. A nova precisa começar depois disso.\n` +
        'Para esticar a atual, use #prorrogar + número de dias.',
    );
  }

  const name = `Desafio ${short(parsed.start)} a ${short(endsOn)}`;
  const { ch, rescheduled } = await repo.scheduleChallenge(
    ctx.bot.id,
    { name, starts_on: parsed.start, ends_on: endsOn },
    { rules: OPEN_DEFAULT_RULES, settings: { ...OPEN_DEFAULT_SETTINGS, timezone: ctx.timezone } },
  );
  if (parsed.start <= today) {
    const started = await startDue(ctx, repo);
    if (started) return;
  }
  const carry = active?.open_mode
    ? 'Quem entrou na competição aberta com #ficargostoso NÃO passa para esta: aqui só entra quem um admin inscrever com #inscrever @pessoa (já dá para inscrever antes do dia).'
    : `No dia, ${active ? `quem está no ${active.name}` : 'quem estava inscrito na última competição'} entra automaticamente (menos quem saiu com #remover).`;
  return ctx.reply(
    [
      `📅 *Competição ${rescheduled ? 'remarcada' : 'marcada'}!* ${ch.name}`,
      `Começa em ${br(ch.starts_on)} e vai até ${br(ch.ends_on)} (${parsed.days} dia${parsed.days > 1 ? 's' : ''}).`,
      carry + (active?.open_mode ? ' A competição aberta é encerrada nesse dia.' : ''),
      ...(active?.open_mode ? [] : ['Novos participantes: #inscrever @pessoa.']),
    ].join('\n'),
  );
}

/** Começa a competição marcada, se o dia chegou, e avisa o grupo. Roda no job e logo depois do comando. */
export async function startDue(ctx: BotContext, repo: SplinterRepo): Promise<boolean> {
  const scheduled = await repo.scheduledChallenge(ctx.bot.id);
  if (!scheduled) return false;
  const today = localDay(ctx.now(), scheduled.timezone);
  const res = await repo.activateScheduled(ctx.bot.id, today);
  if (!res) return false;
  const { ch, carried } = res;
  const days = DateTime.fromISO(ch.ends_on).diff(DateTime.fromISO(ch.starts_on), 'days').days + 1;
  const rules = (await repo.rules(ch.id)).filter((r) => r.active);
  const total = await repo.countActiveParticipants(ch.id);
  ctx.log.info({ bot: ctx.bot.id, challenge: ch.id, carried }, 'competição marcada começou');
  await ctx.reply(
    [
      `🏁 *Começou o ${ch.name}!*`,
      `De ${br(ch.starts_on)} a ${br(ch.ends_on)} (${days} dia${days > 1 ? 's' : ''}). Pontuação zerada para todo mundo.`,
      `Inscritos: ${total}.${total ? '' : ' Admins, inscrevam a turma com #inscrever @pessoa.'}`,
      '',
      '📸 Mandem foto com a hashtag na legenda:',
      ...rules.map((r) => `• ${r.hashtag} - ${r.category}: ${fmt(r.points)} ponto(s)`),
      '',
      'Ranking: #ranking. Regras: #regras. Ao treino, meus alunos! 🐀🥋',
    ].join('\n'),
  );
  return true;
}

/** #prorrogar dias: estica a competição atual (ou a marcada). */
export async function extend(ctx: BotContext, repo: SplinterRepo, ch: Challenge, days: number) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    return ctx.reply(`⚠️ Use: *#prorrogar número de dias*. Ex.: #prorrogar 7 (de 1 a ${MAX_DAYS} dias).`);
  }
  if (ch.open_mode) return ctx.reply('ℹ️ A competição aberta não tem data para acabar: ela vai até alguém mandar #pararmonitoramento.');
  if (ch.status === 'encerrado') {
    return ctx.reply(`ℹ️ O ${ch.name} já foi encerrado. Para uma nova: #iniciarcompeticao data número de dias.`);
  }
  const before = ch.ends_on;
  const after = await repo.extendChallenge(ch.id, days);
  return ctx.reply(
    `⏩ *Competição prorrogada* em ${days} dia${days > 1 ? 's' : ''}! O ${after.name} ia até ${br(before)} e agora vai até *${br(after.ends_on)}*.`,
  );
}

interface FacaoPending {
  by: string;
  at: number;
  challengeId: string;
  keep: number;
  out: string[];
}
const facaoPending = new Map<string, FacaoPending>();

/**
 * Quem fica e quem sai no #facão. Fica quem está nas `keep` primeiras posições do ranking
 * individual; quem empata em pontos com o último que fica, fica também (empate não elimina).
 */
export function cut<T extends { points: number }>(standings: T[], keep: number): { stay: T[]; out: T[] } {
  if (keep >= standings.length) return { stay: standings, out: [] };
  const cutoff = standings[keep - 1]!.points;
  return { stay: standings.filter((s) => s.points >= cutoff), out: standings.filter((s) => s.points < cutoff) };
}

/** #facão N: mostra quem sai e pede #sim. */
export async function askFacao(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage, keep: number) {
  if (!Number.isInteger(keep) || keep < 1) {
    return ctx.reply('⚠️ Use: *#facão número de participantes que ficam*. Ex.: #facão 10 (ficam os 10 primeiros do ranking).');
  }
  if (ch.status !== 'ativo') return ctx.reply(`ℹ️ O ${ch.name} não está em andamento.`);
  const standings = await repo.standings(ch.id);
  const { stay, out } = cut(standings, keep);
  if (!out.length) {
    return ctx.reply(
      standings.length <= keep
        ? `ℹ️ A competição tem ${standings.length} participante(s), então ninguém sai com #facão ${keep}.`
        : `ℹ️ Ninguém sai: todos abaixo do ${keep}º lugar estão empatados com ele em pontos (empate não elimina).`,
    );
  }
  facaoPending.set(ctx.bot.id, { by: msg.senderPhone, at: ctx.now().getTime(), challengeId: ch.id, keep, out: out.map((o) => o.id) });
  const tie = stay.length > keep ? `\n(${stay.length} ficam porque há empate em ${fmt(stay.at(-1)!.points)} pts no ${keep}º lugar: empate não elimina.)` : '';
  return ctx.reply(
    [
      `🔪 *Facão no ${ch.name}*: ficam os ${keep} primeiros do ranking.${tie}`,
      '',
      `Saem (${out.length}):`,
      ...out.map((o) => `• ${o.name} - ${fmt(o.points)} pts`),
      '',
      `Confirma? Responda #sim para aplicar ou #não para cancelar (vale por ${FACAO_TIMEOUT_MIN} minutos).`,
      'Quem sai fica com o histórico guardado e pode voltar com #inscrever @pessoa.',
    ].join('\n'),
  );
}

/** #sim / #não depois de um #facão. Devolve false se não havia #facão esperando resposta. */
export async function answerFacao(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage, yes: boolean): Promise<boolean> {
  const p = facaoPending.get(ctx.bot.id);
  if (!p || p.challengeId !== ch.id) return false;
  if (ctx.now().getTime() - p.at > FACAO_TIMEOUT_MIN * 60_000) {
    facaoPending.delete(ctx.bot.id);
    await ctx.reply('⌛ O pedido de #facão expirou. Ninguém saiu. Se ainda quiser, mande #facão de novo.');
    return true;
  }
  if (!samePhone(p.by, msg.senderPhone)) {
    await ctx.reply('🛡️ Só o admin que mandou o #facão pode confirmar.');
    return true;
  }
  facaoPending.delete(ctx.bot.id);
  if (!yes) {
    await ctx.reply('👍 Facão cancelado. Ninguém saiu.');
    return true;
  }
  // sai exatamente a lista que o admin viu e confirmou
  const standings = await repo.standings(ch.id);
  const out = standings.filter((s) => p.out.includes(s.id));
  const stay = standings.filter((s) => !p.out.includes(s.id));
  await repo.leave(out.map((o) => o.id), 'facao');
  await ctx.reply(
    [
      `🔪 *Facão aplicado!* ${out.length} participante(s) saíram do ${ch.name}.`,
      `Seguem na disputa (${stay.length}): ${stay.map((s) => s.name).join(', ')}.`,
      'O mestre honra quem lutou. Quem ficou: o caminho continua! 🐀🥋',
    ].join('\n'),
  );
  return true;
}

function short(day: string): string {
  return local(new Date(`${day}T12:00:00Z`), 'UTC').toFormat('dd/MM');
}

function fmt(n: number): string {
  const v = Number(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace('.', ',');
}
