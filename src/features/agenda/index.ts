import type { BotContext, BotModule, InboundMessage } from '../../core/types.js';
import { local } from '../../core/time.js';
import { digits } from '../../core/phone.js';
import { REMINDER_CRON, countdownHead, handleReminderCommand, reminderJob } from './lembretes.js';
import { handleCommunityCommand, postToCommunity } from './comunidade.js';
import type { CommunityInfo } from '../../core/types.js';
import { capacityOf, eventPrompt, matchEvent, normalize, parseAgendaCommand, parseExplicit, type EventDraft } from './parse.js';

interface EventRow {
  id: string;
  title: string;
  starts_on: string;
  start_time: string | null;
  place: string | null;
  organizer_name: string | null;
  organizer_phone: string | null;
  details: string | null;
  /** Limite de vagas; null = indefinido. */
  capacity: number | null;
  /** Só os confirmados (fora da lista de espera). */
  attendees: string[];
  /** Lista de espera, na ordem de chegada. */
  waitlist: string[];
  /** Todo mundo (confirmados e espera) com o telefone na mesma posição, para #removerconfirmado. */
  all_names: string[];
  all_phones: string[];
  /** true = na lista de espera, na mesma posição de `all_names`. */
  all_wait: boolean[];
}

const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

function when(e: Pick<EventRow, 'starts_on' | 'start_time'>): string {
  const [y, m, d] = e.starts_on.split('-').map(Number) as [number, number, number];
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${wd}, ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}${e.start_time ? ` às ${e.start_time}` : ''}`;
}

function today(ctx: BotContext): string {
  return local(ctx.now(), ctx.timezone).toISODate()!;
}

/** Eventos de hoje em diante. Um evento sai da lista no dia seguinte à data dele. */
async function upcoming(ctx: BotContext): Promise<EventRow[]> {
  return ctx.sql<EventRow[]>`
    select e.id, e.title, e.starts_on, e.start_time, e.place, e.organizer_name, e.organizer_phone, e.details, e.capacity,
           coalesce(array_agg(a.name order by a.created_at) filter (where a.name is not null and not a.waitlist), '{}') as attendees,
           coalesce(array_agg(a.name order by a.created_at) filter (where a.name is not null and a.waitlist), '{}') as waitlist,
           coalesce(array_agg(a.name order by a.created_at) filter (where a.name is not null), '{}') as all_names,
           coalesce(array_agg(a.phone order by a.created_at) filter (where a.phone is not null), '{}') as all_phones,
           coalesce(array_agg(a.waitlist order by a.created_at) filter (where a.phone is not null), '{}') as all_wait
    from events e left join event_attendees a on a.event_id = e.id
    where e.bot_id = ${ctx.bot.id} and e.status = 'agendado' and e.starts_on >= ${today(ctx)}
    group by e.id order by e.starts_on, e.start_time nulls last, e.created_at`;
}

/** "🎟️ Vagas: 8 de 20 (12 confirmados)" / "🎟️ Vagas: esgotadas (20)" / "🎟️ Vagas: indefinido". */
function seatsLine(e: Pick<EventRow, 'capacity' | 'attendees'>): string {
  if (!e.capacity) return '🎟️ Vagas: indefinido';
  const left = e.capacity - e.attendees.length;
  return left > 0 ? `🎟️ Vagas restantes: ${left} de ${e.capacity}` : `🎟️ Vagas: *esgotadas* (${e.capacity})`;
}

/** Confirmados e lista de espera, um nome por linha. */
function peopleLines(e: Pick<EventRow, 'attendees' | 'waitlist'>, indent: string): string[] {
  const L = [`${indent}✅ Confirmados (${e.attendees.length})${e.attendees.length ? ':' : ''}`];
  for (const n of e.attendees) L.push(`${indent}   • ${n}`);
  if (e.waitlist.length) {
    L.push(`${indent}⏳ Lista de espera (${e.waitlist.length}):`);
    e.waitlist.forEach((n, i) => L.push(`${indent}   ${i + 1}. ${n}`));
  }
  return L;
}

/**
 * Passa gente da lista de espera para confirmado enquanto houver vaga (ou todos, se a vaga for indefinida).
 * Devolve os nomes promovidos.
 */
async function promoteWaitlist(ctx: BotContext, eventId: string): Promise<string[]> {
  const rows = await ctx.sql<{ name: string }[]>`
    with ev as (
      select e.capacity, (select count(*) from event_attendees where event_id = e.id and not waitlist)::int as taken
      from events e where e.id = ${eventId}
    ), nxt as (
      select a.phone from event_attendees a, ev
      where a.event_id = ${eventId} and a.waitlist
      order by a.created_at
      limit (select case when capacity is null then null else greatest(capacity - taken, 0) end from ev)
    )
    update event_attendees set waitlist = false
    where event_id = ${eventId} and phone in (select phone from nxt)
    returning name`;
  return rows.map((r) => r.name);
}

function promotedText(names: string[], title: string): string {
  return names.length ? `\n🎉 ${names.join(', ')} ${names.length > 1 ? 'saíram' : 'saiu'} da lista de espera e ${names.length > 1 ? 'estão confirmados' : 'está confirmado(a)'} em *${title}*!` : '';
}

function listText(events: EventRow[]): string {
  if (!events.length) return '📅 Nenhum evento na agenda. Sugira um aqui no grupo e peça para um admin responder com #agendar.';
  const L = ['📅 *Agenda do grupo*'];
  events.forEach((e, i) => {
    L.push('', `${i + 1}. *${e.title}* - ${when(e)}`);
    const info = [e.place && `📍 ${e.place}`, e.organizer_name && `🙋 ${e.organizer_name}`].filter(Boolean).join(' · ');
    if (info) L.push(`   ${info}`);
    L.push(`   ${seatsLine(e)}`);
    L.push(...peopleLines(e, '   '));
    if (e.details) L.push(`   ℹ️ Detalhes: #detalhar ${e.title}`);
  });
  L.push('', 'Para ir: #comparecer nome do evento');
  return L.join('\n');
}

async function ambiguous(ctx: BotContext, found: EventRow[] | null, events: EventRow[]): Promise<void> {
  if (Array.isArray(found)) {
    await ctx.reply(`🤔 Achei mais de um evento com esse nome: ${found.map((e) => e.title).join(', ')}. Escreva o nome completo.`);
  } else if (!events.length) {
    await ctx.reply('📅 Não há eventos na agenda agora.');
  } else {
    await ctx.reply(`🤔 Não achei esse evento. Os da agenda são: ${events.map((e) => e.title).join(', ')}.`);
  }
}

async function schedule(ctx: BotContext, msg: InboundMessage, extra: string): Promise<void> {
  if (!(await ctx.isAdmin(msg.senderPhone))) {
    await ctx.reply('🛡️ Só os admins podem agendar eventos. Sugira o evento aqui no grupo e peça para um deles responder com #agendar.');
    return;
  }
  const suggestion = msg.quoted?.text ?? '';
  if (!suggestion && !extra) {
    await ctx.reply('📅 Para agendar, responda à mensagem com a sugestão do evento usando #agendar. Ou escreva direto: #agendar Nome / 15/11 19h / Local');
    return;
  }

  const day = today(ctx);
  let draft: EventDraft | null = parseExplicit(extra, day);
  if (!draft) {
    try {
      const weekday = local(ctx.now(), ctx.timezone).setLocale('pt-BR').toFormat('cccc');
      const raw = await ctx.ai.text(eventPrompt(suggestion, extra, day, weekday), { json: true, temperature: 0 });
      const j = JSON.parse(raw.replace(/^```(json)?|```$/g, '').trim());
      draft = {
        title: String(j.title ?? '').trim(),
        date: /^\d{4}-\d{2}-\d{2}$/.test(j.date ?? '') ? j.date : null,
        time: /^\d{2}:\d{2}$/.test(j.time ?? '') ? j.time : null,
        place: j.place ? String(j.place) : null,
        organizer: j.organizer ? String(j.organizer) : null,
        capacity: Number(j.capacity) > 0 ? Math.floor(Number(j.capacity)) : null,
      };
    } catch (err) {
      ctx.log.warn({ err: String(err) }, 'IA falhou ao ler o evento');
    }
  }
  if (!draft?.title || !draft.date) {
    await ctx.reply('🤔 Não consegui entender o nome ou a data do evento. Escreva assim: #agendar Nome do evento / 15/11 19h / Local');
    return;
  }
  draft.capacity ??= capacityOf(`${extra} ${suggestion}`);
  if (draft.date < day) {
    await ctx.reply(`🤔 A data ${draft.date.split('-').reverse().join('/')} já passou. Confira e mande de novo.`);
    return;
  }

  // Quem organiza: o nome escrito no texto; senão, quem sugeriu (a mensagem citada); senão, o admin.
  const suggesterPhone = msg.quoted ? await ctx.contacts.phoneOf(msg.quoted.participant, msg.chatJid).catch(() => '') : '';
  const organizerPhone = suggesterPhone || msg.senderPhone;
  const organizerName = draft.organizer || (suggesterPhone ? await ctx.nameOf(suggesterPhone) : msg.pushName) || null;

  const rows = await ctx.sql<{ id: string }[]>`
    insert into events (bot_id, title, starts_on, start_time, place, organizer_name, organizer_phone, source_msg_id, created_by, capacity)
    values (${ctx.bot.id}, ${draft.title.slice(0, 80)}, ${draft.date}, ${draft.time}, ${draft.place}, ${organizerName},
            ${digits(organizerPhone)}, ${msg.quoted?.messageId ?? null}, ${msg.senderPhone}, ${draft.capacity})
    on conflict (bot_id, source_msg_id) where source_msg_id is not null do nothing
    returning id`;
  if (!rows.length) {
    await ctx.reply('📅 Essa sugestão já está na agenda. Mande #agenda para ver.');
    return;
  }
  const info = [
    draft.place && `📍 ${draft.place}`,
    organizerName && `🙋 Organização: ${organizerName}`,
    draft.capacity ? `🎟️ Vagas: ${draft.capacity}` : '🎟️ Vagas: indefinido (para pôr limite: #vagas nome do evento / 20)',
  ].filter(Boolean);
  await ctx.reply(
    [`📅 Evento agendado: *${draft.title}*`, `🗓️ ${when({ starts_on: draft.date, start_time: draft.time })}`, ...info, '', `Quem vai, mande: #comparecer ${draft.title}`].join('\n'),
  );
}

async function attend(ctx: BotContext, msg: InboundMessage, name: string, going: boolean): Promise<void> {
  const events = await upcoming(ctx);
  const found = matchEvent(events, name);
  if (!found || Array.isArray(found)) return ambiguous(ctx, found, events);
  const who = (await ctx.nameOf(msg.senderPhone)) || msg.pushName || `+${msg.senderPhone}`;
  const phone = digits(msg.senderPhone);
  const idx = found.all_phones.indexOf(phone);
  const onWait = idx >= 0 && found.all_wait[idx] === true;
  if (going) {
    if (idx >= 0) {
      await ctx.sql`update event_attendees set name = ${who} where event_id = ${found.id} and phone = ${phone}`;
      await ctx.reply(
        onWait
          ? `⏳ ${who}, você já está na lista de espera de *${found.title}* (posição ${found.all_wait.slice(0, idx).filter(Boolean).length + 1}).`
          : `✅ ${who}, você já está confirmado(a) em *${found.title}*.`,
      );
      return;
    }
    const full = !!found.capacity && found.attendees.length >= found.capacity;
    await ctx.sql`insert into event_attendees (event_id, phone, name, waitlist) values (${found.id}, ${phone}, ${who}, ${full})
      on conflict (event_id, phone) do update set name = excluded.name`;
    if (full) {
      await ctx.reply(
        `⏳ As vagas de *${found.title}* esgotaram (${found.capacity}). ${who} entrou na *lista de espera*, posição ${found.waitlist.length + 1}. Se alguém desistir, você entra automaticamente.`,
      );
      return;
    }
    const total = found.attendees.length + 1;
    const seats = found.capacity ? ` Restam ${found.capacity - total} de ${found.capacity} vagas.` : '';
    await ctx.reply(`✅ ${who} confirmou presença em *${found.title}* (${when(found)}). Já são ${total} confirmados.${seats}`);
  } else {
    await ctx.sql`delete from event_attendees where event_id = ${found.id} and phone = ${phone}`;
    const promoted = idx >= 0 && !onWait ? await promoteWaitlist(ctx, found.id) : [];
    await ctx.reply(`👋 ${who} saiu da ${onWait ? 'lista de espera' : 'lista'} de *${found.title}*.${promotedText(promoted, found.title)}`);
  }
}

/** #vagas evento / 20: muda o limite de vagas (admin ou organizador). "indefinido" tira o limite. Sem número, mostra. */
async function seats(ctx: BotContext, msg: InboundMessage, name: string, value: string): Promise<void> {
  const events = await upcoming(ctx);
  const found = matchEvent(events, name);
  if (!found || Array.isArray(found)) return ambiguous(ctx, found, events);
  if (!value) {
    await ctx.reply(`*${found.title}*\n${seatsLine(found)} · ✅ ${found.attendees.length} confirmados${found.waitlist.length ? ` · ⏳ ${found.waitlist.length} na espera` : ''}`);
    return;
  }
  if (!(await canManage(ctx, msg, found))) {
    await ctx.reply('🛡️ Só os admins ou quem organiza o evento podem mudar as vagas.');
    return;
  }
  const n = /^\d+$/.test(value) ? Number(value) : null;
  if (n === null && !/^(indefinid[oa]|sem limite|ilimitad[oa]|livre)$/i.test(value)) {
    await ctx.reply('🤔 Não entendi a quantidade. Ex.: #vagas Churrasco / 20 (ou #vagas Churrasco / indefinido para tirar o limite)');
    return;
  }
  if (n === 0) {
    await ctx.reply('🤔 O evento precisa de pelo menos 1 vaga. Para tirar o limite: #vagas nome do evento / indefinido');
    return;
  }
  await ctx.sql`update events set capacity = ${n} where id = ${found.id}`;
  const promoted = await promoteWaitlist(ctx, found.id);
  const L = [n ? `🎟️ *${found.title}* agora tem ${n} vagas.` : `🎟️ *${found.title}* agora tem vagas *indefinidas* (sem limite).`];
  if (n && found.attendees.length > n) {
    L.push(`⚠️ Já há ${found.attendees.length} confirmados, mais que as vagas. Ninguém foi tirado; se precisar, use #removerconfirmado.`);
  }
  await ctx.reply(L.join('\n') + promotedText(promoted, found.title));
}

async function cancel(ctx: BotContext, msg: InboundMessage, name: string): Promise<void> {
  if (!(await ctx.isAdmin(msg.senderPhone))) {
    await ctx.reply('🛡️ Só os admins podem cancelar eventos.');
    return;
  }
  const events = await upcoming(ctx);
  const found = matchEvent(events, name);
  if (!found || Array.isArray(found)) return ambiguous(ctx, found, events);
  await ctx.sql`update events set status = 'cancelado' where id = ${found.id}`;
  await ctx.reply(`❌ Evento *${found.title}* (${when(found)}) cancelado.`);
}

/** Admin ou quem organiza o evento. */
async function canManage(ctx: BotContext, msg: InboundMessage, e: EventRow): Promise<boolean> {
  return (!!e.organizer_phone && e.organizer_phone === digits(msg.senderPhone)) || (await ctx.isAdmin(msg.senderPhone));
}

/** #detalhar evento: mostra o texto detalhado. Admin/organizador grava com "#detalhar evento / texto" (ou texto nas linhas de baixo). */
async function details(ctx: BotContext, msg: InboundMessage, name: string, text: string | null): Promise<void> {
  const events = await upcoming(ctx);
  const found = matchEvent(events, name);
  if (!found || Array.isArray(found)) return ambiguous(ctx, found, events);

  if (text) {
    if (!(await canManage(ctx, msg, found))) {
      await ctx.reply('🛡️ Só os admins ou quem organiza o evento podem mudar os detalhes. Para ver: #detalhar nome do evento');
      return;
    }
    const clear = /^(apagar|limpar|remover)$/i.test(text);
    await ctx.sql`update events set details = ${clear ? null : text.slice(0, 3000)} where id = ${found.id}`;
    await ctx.reply(
      clear
        ? `🗑️ Detalhes de *${found.title}* apagados.`
        : `📝 Detalhes de *${found.title}* salvos. Para ver: #detalhar ${found.title}`,
    );
    return;
  }

  const L = [`📅 *${found.title}*`, `🗓️ ${when(found)}`];
  if (found.place) L.push(`📍 ${found.place}`);
  if (found.organizer_name) L.push(`🙋 Organização: ${found.organizer_name}`);
  L.push('', found.details ? `📝 *Detalhes*\n${found.details}` : '📝 Este evento ainda não tem detalhes. Um admin ou quem organiza pode pôr com: #detalhar nome do evento / texto');
  L.push('', seatsLine(found), ...peopleLines(found, ''));
  L.push('', `Para ir: #comparecer ${found.title}`);
  await ctx.reply(L.join('\n'));
}

/**
 * Tira alguém da lista de confirmados (confirmou mas não vai). Só admin ou quem organiza.
 * Pessoa pelo nome da lista, por @menção ou respondendo à mensagem dela. Evento opcional se a pessoa
 * só estiver em um.
 */
async function removeAttendee(ctx: BotContext, msg: InboundMessage, person: string, name: string): Promise<void> {
  const events = await upcoming(ctx);
  // Quem: @menção ou mensagem respondida (aí o texto que sobra é o nome do evento); senão, o nome escrito.
  const jid = msg.mentions[0] ?? (msg.quoted && !name ? msg.quoted.participant : undefined);
  let phone = '';
  if (jid) {
    phone = digits(await ctx.contacts.phoneOf(jid, msg.chatJid).catch(() => ''));
    if (!name) name = person.replace(/@\S+/g, '').trim();
    person = '';
  }
  if (!phone && !person) {
    await ctx.reply('🤔 Diga quem sair da lista. Ex.: #removerconfirmado Ana / Churrasco (ou marque a pessoa com @)');
    return;
  }

  // Sem separador ("#removerconfirmado Wendel Paraty"): se o texto termina com o nome de um evento, separa.
  if (!name && person) {
    const np = normalize(person);
    const tail = events
      .filter((e) => normalize(e.title) && np.endsWith(` ${normalize(e.title)}`))
      .sort((a, b) => b.title.length - a.title.length)[0];
    if (tail) {
      name = tail.title;
      person = person.split(/\s+/).slice(0, -normalize(tail.title).split(' ').length).join(' ');
    }
  }

  let pool = events;
  if (name) {
    const found = matchEvent(events, name);
    if (!found || Array.isArray(found)) return ambiguous(ctx, found, events);
    pool = [found];
  }

  // Todas as inscrições (evento, pessoa) que batem.
  const n = normalize(person);
  const hits: { e: EventRow; phone: string; name: string }[] = [];
  for (const e of pool) {
    e.all_names.forEach((an, i) => {
      const ap = e.all_phones[i]!;
      if (phone ? ap === phone : normalize(an) === n) hits.push({ e, phone: ap, name: an });
    });
  }
  if (!hits.length && !phone && n) {
    for (const e of pool) {
      e.all_names.forEach((an, i) => {
        if (normalize(an).includes(n)) hits.push({ e, phone: e.all_phones[i]!, name: an });
      });
    }
  }
  const who = person || 'essa pessoa';
  if (!hits.length) {
    await ctx.reply(`🤔 Não achei ${who} na lista de confirmados${pool.length === 1 ? ` de *${pool[0]!.title}*` : ''}. Veja os nomes com #agenda.`);
    return;
  }
  const evIds = new Set(hits.map((h) => h.e.id));
  if (evIds.size > 1) {
    const titles = [...new Set(hits.map((h) => h.e.title))];
    await ctx.reply(`🤔 ${hits[0]!.name} está em mais de um evento: ${titles.join(', ')}. Diga qual: #removerconfirmado ${hits[0]!.name} / nome do evento`);
    return;
  }
  if (new Set(hits.map((h) => h.phone)).size > 1) {
    await ctx.reply(`🤔 Tem mais de uma pessoa com esse nome: ${hits.map((h) => h.name).join(', ')}. Escreva o nome completo como aparece na #agenda.`);
    return;
  }
  const hit = hits[0]!;
  if (!(await canManage(ctx, msg, hit.e))) {
    await ctx.reply('🛡️ Só os admins ou quem organiza o evento podem tirar alguém da lista. Se for você, mande: #desistir nome do evento');
    return;
  }
  const wasWaiting = hit.e.all_wait[hit.e.all_phones.indexOf(hit.phone)] === true;
  await ctx.sql`delete from event_attendees where event_id = ${hit.e.id} and phone = ${hit.phone}`;
  if (wasWaiting) {
    await ctx.reply(`👋 ${hit.name} saiu da lista de espera de *${hit.e.title}*.`);
    return;
  }
  const promoted = await promoteWaitlist(ctx, hit.e.id);
  const total = hit.e.attendees.length - 1 + promoted.length;
  await ctx.reply(`👋 ${hit.name} saiu da lista de *${hit.e.title}*. Agora são ${total} confirmados.${promotedText(promoted, hit.e.title)}`);
}

/** Lembrete para o grupo de avisos da comunidade: cada evento como na #agenda, mais os detalhes. Sem marcar ninguém. */
export function communityText(soon: EventRow[], later: EventRow[], today: string, info: Pick<CommunityInfo, 'groupName'>): string {
  const L = [`⏰ *Lembrete da agenda*${info.groupName ? ` - ${info.groupName}` : ''}`];
  const item = (e: EventRow, head: string) => {
    L.push('', head);
    const extra = [e.place && `📍 ${e.place}`, e.organizer_name && `🙋 ${e.organizer_name}`].filter(Boolean).join(' · ');
    if (extra) L.push(`   ${extra}`);
    L.push(`   ${seatsLine(e)}`, ...peopleLines(e, '   '));
    if (e.details) L.push('   📝 *Detalhes*', ...e.details.split('\n').map((l) => `   ${l}`));
  };
  for (const e of soon) item(e, `${countdownHead(e, today)} (${when(e)})`);
  if (later.length) {
    L.push('', soon.length ? '📅 *Mais para frente*' : '📅 *Próximos eventos*');
    for (const e of later) item(e, `• *${e.title}* - ${when(e)}`);
  }
  L.push('', `Para confirmar presença, mande #comparecer nome do evento no grupo${info.groupName ? ` *${info.groupName}*` : ' do evento'}.`);
  return L.join('\n');
}

/** Agenda de eventos do grupo. Função do núcleo: vale para todos os bots, a qualquer momento. */
export const agenda: BotModule = {
  id: 'agenda',
  async handle(ctx, msg) {
    if (msg.type !== 'text') return false;
    if (await handleReminderCommand(ctx, msg)) return true;
    if (await handleCommunityCommand(ctx, msg)) return true;
    const cmd = parseAgendaCommand(msg.text);
    if (!cmd) return false;
    switch (cmd.type) {
      case 'agenda':
        await ctx.reply(listText(await upcoming(ctx)));
        break;
      case 'agendar':
        await schedule(ctx, msg, cmd.text);
        break;
      case 'comparecer':
        await attend(ctx, msg, cmd.name, true);
        break;
      case 'desistir':
        await attend(ctx, msg, cmd.name, false);
        break;
      case 'cancelar':
        await cancel(ctx, msg, cmd.name);
        break;
      case 'detalhar':
        await details(ctx, msg, cmd.name, cmd.details);
        break;
      case 'vagas':
        await seats(ctx, msg, cmd.name, cmd.value);
        break;
      case 'remover':
        await removeAttendee(ctx, msg, cmd.person, cmd.name);
        break;
    }
    return true;
  },
  jobs: [
    {
      // Uma vez por dia marca como passados os eventos de ontem para trás (a lista já os esconde).
      name: 'eventos-passados',
      cron: '5 0 * * *',
      async run(ctx) {
        await ctx.sql`update events set status = 'passado'
          where bot_id = ${ctx.bot.id} and status = 'agendado' and starts_on < ${today(ctx)}`;
      },
    },
    {
      // Lembrete às 9h: semanal (segunda) e diário na semana do evento, marcando todo mundo.
      name: 'lembretes-agenda',
      cron: REMINDER_CRON,
      run: (ctx) =>
        reminderJob(ctx, upcoming, when, (c, soon, later, day) => postToCommunity(c, (info) => communityText(soon, later, day, info), day)),
    },
  ],
};

export { listText as agendaText };
