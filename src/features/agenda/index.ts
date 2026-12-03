import type { BotContext, BotModule, InboundMessage } from '../../core/types.js';
import { local } from '../../core/time.js';
import { digits } from '../../core/phone.js';
import { REMINDER_CRON, handleReminderCommand, reminderJob } from './lembretes.js';
import { eventPrompt, matchEvent, normalize, parseAgendaCommand, parseExplicit, type EventDraft } from './parse.js';

interface EventRow {
  id: string;
  title: string;
  starts_on: string;
  start_time: string | null;
  place: string | null;
  organizer_name: string | null;
  organizer_phone: string | null;
  details: string | null;
  attendees: string[];
  /** Telefones na mesma ordem de `attendees`. */
  attendee_phones: string[];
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
    select e.id, e.title, e.starts_on, e.start_time, e.place, e.organizer_name, e.organizer_phone, e.details,
           coalesce(array_agg(a.name order by a.created_at) filter (where a.name is not null), '{}') as attendees,
           coalesce(array_agg(a.phone order by a.created_at) filter (where a.phone is not null), '{}') as attendee_phones
    from events e left join event_attendees a on a.event_id = e.id
    where e.bot_id = ${ctx.bot.id} and e.status = 'agendado' and e.starts_on >= ${today(ctx)}
    group by e.id order by e.starts_on, e.start_time nulls last, e.created_at`;
}

function listText(events: EventRow[]): string {
  if (!events.length) return '📅 Nenhum evento na agenda. Sugira um aqui no grupo e peça para um admin responder com #agendar.';
  const L = ['📅 *Agenda do grupo*'];
  events.forEach((e, i) => {
    L.push('', `${i + 1}. *${e.title}* - ${when(e)}`);
    const info = [e.place && `📍 ${e.place}`, e.organizer_name && `🙋 ${e.organizer_name}`].filter(Boolean).join(' · ');
    if (info) L.push(`   ${info}`);
    L.push(`   ✅ Confirmados (${e.attendees.length})${e.attendees.length ? ':' : ''}`);
    for (const name of e.attendees) L.push(`      • ${name}`);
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
    await ctx.reply('📅 Para agendar, responda à mensagem com a sugestão do evento usando #agendar. Ou escreva direto: #agendar Nome | 15/11 19h | Local');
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
      };
    } catch (err) {
      ctx.log.warn({ err: String(err) }, 'IA falhou ao ler o evento');
    }
  }
  if (!draft?.title || !draft.date) {
    await ctx.reply('🤔 Não consegui entender o nome ou a data do evento. Escreva assim: #agendar Nome do evento | 15/11 19h | Local');
    return;
  }
  if (draft.date < day) {
    await ctx.reply(`🤔 A data ${draft.date.split('-').reverse().join('/')} já passou. Confira e mande de novo.`);
    return;
  }

  // Quem organiza: o nome escrito no texto; senão, quem sugeriu (a mensagem citada); senão, o admin.
  const suggesterPhone = msg.quoted ? await ctx.contacts.phoneOf(msg.quoted.participant, msg.chatJid).catch(() => '') : '';
  const organizerPhone = suggesterPhone || msg.senderPhone;
  const organizerName = draft.organizer || (suggesterPhone ? await ctx.nameOf(suggesterPhone) : msg.pushName) || null;

  const rows = await ctx.sql<{ id: string }[]>`
    insert into events (bot_id, title, starts_on, start_time, place, organizer_name, organizer_phone, source_msg_id, created_by)
    values (${ctx.bot.id}, ${draft.title.slice(0, 80)}, ${draft.date}, ${draft.time}, ${draft.place}, ${organizerName},
            ${digits(organizerPhone)}, ${msg.quoted?.messageId ?? null}, ${msg.senderPhone})
    on conflict (bot_id, source_msg_id) where source_msg_id is not null do nothing
    returning id`;
  if (!rows.length) {
    await ctx.reply('📅 Essa sugestão já está na agenda. Mande #agenda para ver.');
    return;
  }
  const info = [draft.place && `📍 ${draft.place}`, organizerName && `🙋 Organização: ${organizerName}`].filter(Boolean);
  await ctx.reply(
    [`📅 Evento agendado: *${draft.title}*`, `🗓️ ${when({ starts_on: draft.date, start_time: draft.time })}`, ...info, '', `Quem vai, mande: #comparecer ${draft.title}`].join('\n'),
  );
}

async function attend(ctx: BotContext, msg: InboundMessage, name: string, going: boolean): Promise<void> {
  const events = await upcoming(ctx);
  const found = matchEvent(events, name);
  if (!found || Array.isArray(found)) return ambiguous(ctx, found, events);
  const who = (await ctx.nameOf(msg.senderPhone)) || msg.pushName || `+${msg.senderPhone}`;
  if (going) {
    await ctx.sql`insert into event_attendees (event_id, phone, name) values (${found.id}, ${digits(msg.senderPhone)}, ${who})
      on conflict (event_id, phone) do update set name = excluded.name`;
    const total = found.attendees.includes(who) ? found.attendees.length : found.attendees.length + 1;
    await ctx.reply(`✅ ${who} confirmou presença em *${found.title}* (${when(found)}). Já são ${total} confirmados.`);
  } else {
    await ctx.sql`delete from event_attendees where event_id = ${found.id} and phone = ${digits(msg.senderPhone)}`;
    await ctx.reply(`👋 ${who} saiu da lista de *${found.title}*.`);
  }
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

/** #detalhar evento: mostra o texto detalhado. Admin/organizador grava com "#detalhar evento | texto" (ou texto nas linhas de baixo). */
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
  L.push('', found.details ? `📝 *Detalhes*\n${found.details}` : '📝 Este evento ainda não tem detalhes. Um admin ou quem organiza pode pôr com: #detalhar nome do evento | texto');
  L.push('', `✅ Confirmados (${found.attendees.length})${found.attendees.length ? ':' : ''}`);
  for (const n of found.attendees) L.push(`   • ${n}`);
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
    await ctx.reply('🤔 Diga quem sair da lista. Ex.: #removerconfirmado Ana | Churrasco (ou marque a pessoa com @)');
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
    e.attendees.forEach((an, i) => {
      const ap = e.attendee_phones[i]!;
      if (phone ? ap === phone : normalize(an) === n) hits.push({ e, phone: ap, name: an });
    });
  }
  if (!hits.length && !phone && n) {
    for (const e of pool) {
      e.attendees.forEach((an, i) => {
        if (normalize(an).includes(n)) hits.push({ e, phone: e.attendee_phones[i]!, name: an });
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
    await ctx.reply(`🤔 ${hits[0]!.name} está em mais de um evento: ${titles.join(', ')}. Diga qual: #removerconfirmado ${hits[0]!.name} | nome do evento`);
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
  await ctx.sql`delete from event_attendees where event_id = ${hit.e.id} and phone = ${hit.phone}`;
  await ctx.reply(`👋 ${hit.name} saiu da lista de *${hit.e.title}*. Agora são ${hit.e.attendees.length - 1} confirmados.`);
}

/** Agenda de eventos do grupo. Função do núcleo: vale para todos os bots, a qualquer momento. */
export const agenda: BotModule = {
  id: 'agenda',
  async handle(ctx, msg) {
    if (msg.type !== 'text') return false;
    if (await handleReminderCommand(ctx, msg)) return true;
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
      run: (ctx) => reminderJob(ctx, upcoming, when),
    },
  ],
};

export { listText as agendaText };
