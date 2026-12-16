import type { BotContext, CommunityInfo, InboundMessage } from '../../core/types.js';
import { adminOnly } from '../admins/index.js';
import { setSetting, settings } from '../curiar/index.js';

/**
 * Agenda no grupo de avisos da Comunidade do WhatsApp (núcleo, todos os bots com agenda).
 * Se o grupo do bot faz parte de uma comunidade, o lembrete da agenda (mesma regra: semana do evento todo dia,
 * mais para frente na segunda) também vai para o grupo de avisos, com os detalhes de cada evento.
 * Vem desligado; admin liga com #ativarcomunidade. Só admins da comunidade postam no grupo de avisos,
 * então o número do bot precisa ser admin da comunidade.
 */

async function ownPhone(ctx: BotContext): Promise<string | undefined> {
  const [conn] = await ctx.sql<{ own_phone: string | null }[]>`select own_phone from wa_connections where id = ${ctx.bot.connectionId}`;
  return conn?.own_phone ?? undefined;
}

export async function community(ctx: BotContext): Promise<CommunityInfo | null> {
  if (typeof ctx.wa.communityOf !== 'function') return null;
  return ctx.wa.communityOf(ctx.bot.chatJid, await ownPhone(ctx));
}

/** Posta no grupo de avisos da comunidade, se estiver ligado. Guarda o resultado para o #comunidade mostrar. */
export async function postToCommunity(ctx: BotContext, text: (info: CommunityInfo) => string, today: string): Promise<void> {
  if ((await settings(ctx)).avisos_comunidade !== true) return;
  let info: CommunityInfo | null = null;
  try {
    info = await community(ctx);
    if (!info?.announceJid) throw new Error(info ? 'não achei o grupo de avisos da comunidade' : 'o grupo não faz parte de uma comunidade');
    await ctx.wa.sendText(info.announceJid, text(info));
    await setSetting(ctx, { avisos_comunidade_ultimo: { dia: today, ok: true } });
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'não consegui postar a agenda no grupo de avisos da comunidade');
    await setSetting(ctx, { avisos_comunidade_ultimo: { dia: today, ok: false, erro: String(err).slice(0, 200) } });
  }
}

function describe(info: CommunityInfo | null): string[] {
  if (!info) return ['🏘️ Este grupo *não faz parte* de uma Comunidade do WhatsApp (ou o WhatsApp não informou).'];
  const L = [`🏘️ Este grupo faz parte da comunidade${info.name ? ` *${info.name}*` : ''}.`];
  if (!info.announceJid) L.push('⚠️ Não encontrei o grupo de avisos da comunidade pelo número do bot.');
  else if (info.botIsAdmin === false) L.push('⚠️ O número do bot *não é admin* da comunidade, e só admins postam no grupo de avisos. Promova o bot a admin da comunidade.');
  else L.push('📣 Grupo de avisos encontrado.');
  return L;
}

const TOGGLE = /^[#!](des)?ativar\s*(avisos\s*)?(d[aon]\s*)?comunidade\s*$/iu;
const STATUS = /^[#!]comunidade\s*$/iu;

/** #comunidade (mostra), #ativarcomunidade / #desativarcomunidade (só admins). */
export async function handleCommunityCommand(ctx: BotContext, msg: InboundMessage): Promise<boolean> {
  const t = msg.text.trim();
  const toggle = TOGGLE.exec(t);
  if (!toggle && !STATUS.test(t)) return false;
  if (toggle && !(await ctx.isAdmin(msg.senderPhone))) {
    await ctx.reply(adminOnly('ligar ou desligar a agenda no grupo de avisos da comunidade'));
    return true;
  }
  let info: CommunityInfo | null = null;
  try {
    info = await community(ctx);
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'falhou a consulta da comunidade');
    const why = String((err as Error)?.message ?? err).slice(0, 200);
    await ctx.reply(`🤔 Não consegui ver se o grupo é de uma comunidade: ${why}. Tente de novo em alguns minutos.`);
    return true;
  }
  const s = await settings(ctx);
  if (!toggle) {
    const on = s.avisos_comunidade === true;
    const last = s.avisos_comunidade_ultimo as { dia?: string; ok?: boolean; erro?: string } | undefined;
    const L = describe(info);
    L.push(
      on
        ? '✅ Agenda no grupo de avisos: *ligada*. Os lembretes da agenda (com os detalhes de cada evento) também vão para lá. Admins desligam com #desativarcomunidade'
        : '⏸️ Agenda no grupo de avisos: *desligada*. Admins ligam com #ativarcomunidade',
    );
    if (last?.dia) L.push(last.ok ? `Último envio: ${last.dia.split('-').reverse().join('/')} ✅` : `Último envio falhou (${last.dia.split('-').reverse().join('/')}): ${last.erro ?? 'erro'}`);
    await ctx.reply(L.join('\n'));
    return true;
  }
  const on = !toggle[1];
  if (on && !info?.announceJid) {
    await ctx.reply([...describe(info), '', 'Por isso não liguei a agenda no grupo de avisos.'].join('\n'));
    return true;
  }
  await setSetting(ctx, { avisos_comunidade: on });
  await ctx.reply(
    on
      ? [
          ...describe(info),
          '',
          '✅ Agenda no grupo de avisos *ligada*! Quando eu lembrar os eventos aqui (semana do evento todo dia às 9h; os mais para frente às segundas), posto também no grupo de avisos, com os detalhes. Para desligar: #desativarcomunidade',
        ].join('\n')
      : '⏸️ Agenda no grupo de avisos desligada. Os lembretes continuam só aqui no grupo.',
  );
  return true;
}
