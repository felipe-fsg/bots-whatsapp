import type { BotContext, BotModule, InboundMessage } from '../../core/types.js';
import { digits } from '../../core/phone.js';
import { realPhones } from '../../core/members.js';
import { purgeDeparted, trackDepartures, trackFormerMembers } from './saidas.js';

/** Mensagem padrão de boas-vindas. {nome} vira o nome de quem entrou. */
export const DEFAULT_WELCOME = `👋 Seja bem-vindo(a)!

{nome}

📸 Ative a visibilidade da sua foto de perfil para todos

🔇 Recomendamos desativar as notificações e download automático de mídias

⚠️ Copie e cole esse modelo para sua apresentação:

NOME:
IDADE:
BAIRRO/CIDADE:
@ DO INSTA:
ORIENTAÇÃO SEXUAL:
PROFISSÃO:

Conta um pouco mais sobre você também: o que curte fazer, signo, time… queremos te conhecer!`;

interface WelcomeSettings {
  on: boolean;
  text: string;
}

async function load(ctx: BotContext): Promise<WelcomeSettings> {
  const [row] = await ctx.sql<{ settings: Record<string, unknown> }[]>`select settings from bots where id = ${ctx.bot.id}`;
  const s = row?.settings ?? {};
  return {
    on: s.boas_vindas !== false,
    text: typeof s.boas_vindas_texto === 'string' && s.boas_vindas_texto.trim() ? s.boas_vindas_texto : DEFAULT_WELCOME,
  };
}

async function save(ctx: BotContext, patch: Record<string, unknown>): Promise<void> {
  await ctx.sql`update bots set settings = settings || ${ctx.sql.json(patch as never)} where id = ${ctx.bot.id}`;
}

/** "5511987654321" -> "+55 11 98765-4321" */
export function prettyPhone(phone: string): string {
  const d = digits(phone);
  const m = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(d);
  return m ? `+55 ${m[1]} ${m[2]}-${m[3]}` : d ? `+${d}` : '';
}

/**
 * Onde vai o nome de quem entrou: {nome}, {nome da pessoa}, {pessoa}, [nome], {membro}...
 * Qualquer coisa entre chaves ou colchetes que fale de nome/pessoa/membro/fulano.
 */
const PLACEHOLDER = /[{[]\s*[^{}[\]\n]{0,30}?\b(?:nome|pessoa|membro|fulan[oa]|novat[oa]|participante)\b[^{}[\]\n]{0,30}?\s*[}\]]/giu;

export function hasPlaceholder(template: string): boolean {
  return new RegExp(PLACEHOLDER.source, PLACEHOLDER.flags).test(template);
}

export function welcomeText(template: string, name: string): string {
  return hasPlaceholder(template) ? template.replace(new RegExp(PLACEHOLDER.source, PLACEHOLDER.flags), () => name) : `${name}\n\n${template}`;
}

/** Telefone (ou LID) de um membro, usado como chave em group_members. */
async function memberKey(ctx: BotContext, jid: string, chatJid: string): Promise<{ key: string; phone: string }> {
  const phone = jid.endsWith('@s.whatsapp.net') ? digits(jid) : await ctx.contacts.phoneOf(jid, chatJid).catch(() => '');
  return { key: phone || jid, phone };
}

/**
 * Marca o membro como recebido e devolve true se ele ainda não tinha ganhado boas-vindas.
 * Quem já estava no grupo quando o bot começou a acompanhar não recebe.
 */
async function claim(ctx: BotContext, key: string): Promise<boolean> {
  const rows = await ctx.sql`
    insert into group_members (bot_id, member_key, welcomed_at) values (${ctx.bot.id}, ${key}, now())
    on conflict (bot_id, member_key) do nothing returning member_key`;
  return rows.length > 0;
}

async function welcome(ctx: BotContext, cfg: WelcomeSettings, phone: string): Promise<void> {
  // Quem volta para o grupo pode já ter nome conhecido; senão, mostramos o telefone.
  const known = (phone && (await ctx.nameOf(phone))) || '';
  if (phone && typeof ctx.wa.sendTextMentions === 'function') {
    try {
      // Igual ao #quem: a AvisaAPI só marca de verdade pelo telefone (pelo LID não pega). Quem não tem o
      // contato salvo vê só o número verde, então o nome vai junto quando o bot já conhece a pessoa.
      const tag = `@${phone}${known ? ` (*${known}*)` : ''}`;
      return await ctx.wa.sendTextMentions(ctx.bot.chatJid, welcomeText(cfg.text, tag), [`${phone}@s.whatsapp.net`]);
    } catch (err) {
      ctx.log.warn({ err: String(err) }, 'não consegui marcar nas boas-vindas; mandando sem marcar');
    }
  }
  await ctx.reply(welcomeText(cfg.text, known || prettyPhone(phone) || 'pessoa nova'));
}

async function greet(ctx: BotContext, msg: InboundMessage): Promise<void> {
  const cfg = await load(ctx);
  for (const jid of msg.joined ?? []) {
    const { key, phone } = await memberKey(ctx, jid, msg.chatJid);
    if ((await claim(ctx, key)) && cfg.on) await welcome(ctx, cfg, phone);
  }
}

/**
 * A AvisaAPI não avisa quando alguém entra pelo link. Então, de tempos em tempos,
 * o bot compara a lista de membros com a anterior e dá boas-vindas a quem é novo.
 */
export async function checkMembers(ctx: BotContext): Promise<void> {
  const members = await ctx.wa.listGroupMembers(ctx.bot.chatJid);
  if (!members.length) return; // falha ou grupo não encontrado: não mexe em nada
  const keys = [...new Set(members.map((m) => digits(m.phone) || m.lid || m.jid).filter(Boolean))];
  const counted = await ctx.sql<{ n: number }[]>`select count(*)::int as n from group_members where bot_id = ${ctx.bot.id} and welcomed_at is null`;
  const n = counted[0]?.n ?? 0;

  if (n === 0) {
    // Primeira vez (ninguém anotado como já presente): só anota quem já está no grupo.
    await ctx.sql`insert into group_members (bot_id, member_key) select ${ctx.bot.id}, unnest(${keys}::text[]) on conflict do nothing`;
    return;
  }
  // Quem entrou pelo aviso de histórico pode ter sido anotado pelo LID: passa a usar o telefone.
  for (const m of members) {
    const phone = digits(m.phone);
    if (m.lid && phone) {
      await ctx.sql`update group_members set member_key = ${phone} where bot_id = ${ctx.bot.id} and member_key = ${m.lid}
        and not exists (select 1 from group_members where bot_id = ${ctx.bot.id} and member_key = ${phone})`;
    }
  }
  // Quem saiu é esquecido; se voltar, ganha boas-vindas de novo.
  const gone = await ctx.sql<{ member_key: string }[]>`
    delete from group_members where bot_id = ${ctx.bot.id} and not (member_key = any(${keys}::text[])) returning member_key`;
  // LGPD: quem saiu tem os dados pessoais deste grupo apagados depois de 48 h (se não voltar antes).
  try {
    const known = (await ctx.sql<{ n: number }[]>`select count(*)::int as n from group_members where bot_id = ${ctx.bot.id}`)[0]!.n + gone.length;
    const ids = members.flatMap((m) => [m.lid, m.jid].filter((x): x is string => !!x));
    const real = await realPhones(ctx, members);
    const phones = [...members.map((m) => digits(m.phone)), ...real];
    await trackDepartures(ctx, gone.map((g) => g.member_key), known, ids, phones);
    // Quem já tinha saído antes: só confere se o bot sabe o telefone de quase todo mundo do grupo,
    // senão alguém que está no grupo (só com LID) poderia parecer ex-membro.
    const unknown = real.filter((p) => !p).length;
    if (unknown <= members.length * 0.1) await trackFormerMembers(ctx, phones);
    else ctx.log.warn({ unknown, total: members.length }, 'saídas: telefones desconhecidos demais; não confiro ex-membros antigos');
    await purgeDeparted(ctx);
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'saídas: falhou ao anotar ou apagar dados de quem saiu');
  }
  await ctx.sql`update group_members set seen_at = now() where bot_id = ${ctx.bot.id}`;

  const cfg = await load(ctx);
  for (const m of members) {
    const key = digits(m.phone) || m.lid || m.jid;
    if (key && (await claim(ctx, key)) && cfg.on) await welcome(ctx, cfg, digits(m.phone));
  }
}

async function command(ctx: BotContext, msg: InboundMessage, arg: string): Promise<void> {
  if (!(await ctx.isAdmin(msg.senderPhone))) {
    await ctx.reply('🛡️ Só os admins podem mudar a mensagem de boas-vindas.');
    return;
  }
  const word = arg.trim().toLowerCase();
  if (!word) {
    const cfg = await load(ctx);
    await ctx.reply(
      [
        `👋 Boas-vindas ${cfg.on ? 'ligadas' : 'desligadas'}. Quando alguém entra no grupo, o bot manda:`,
        '',
        welcomeText(cfg.text, '(nome da pessoa)'),
        '',
        '🛡️ Para trocar: #boasvindas e o texto novo (use {nome} onde vai a marcação da pessoa). #boasvindas padrão volta ao original. #desativarboasvindas / #ativarboasvindas desliga ou liga.',
      ].join('\n'),
    );
    return;
  }
  if (word === 'desligar') {
    await save(ctx, { boas_vindas: false });
    await ctx.reply('🔕 Boas-vindas desligadas: quem entrar no grupo não recebe mais a mensagem. Para voltar: #ativarboasvindas');
  } else if (word === 'ligar') {
    await save(ctx, { boas_vindas: true });
    await ctx.reply('👋 Boas-vindas ligadas: quem entrar no grupo recebe a mensagem. Para desligar: #desativarboasvindas');
  } else if (/^padr[aã]o$/.test(word)) {
    await save(ctx, { boas_vindas_texto: null });
    await ctx.reply('👋 Voltamos à mensagem de boas-vindas original. Mande #boasvindas para ver.');
  } else {
    await save(ctx, { boas_vindas_texto: arg.trim(), boas_vindas: true });
    await ctx.reply(`👋 Mensagem de boas-vindas trocada. Ficou assim:\n\n${welcomeText(arg.trim(), '(nome da pessoa)')}`);
  }
}

/**
 * #limpar (admins): apaga na hora, sem esperar as 48 h, os dados pessoais de quem tem cadastro
 * no grupo mas não está mais na lista de membros.
 */
async function cleanNow(ctx: BotContext, msg: InboundMessage): Promise<void> {
  if (!(await ctx.isAdmin(msg.senderPhone))) {
    await ctx.reply('🛡️ Só os admins podem usar o #limpar.');
    return;
  }
  let members: Awaited<ReturnType<typeof ctx.wa.listGroupMembers>> = [];
  try {
    members = await ctx.wa.listGroupMembers(ctx.bot.chatJid);
  } catch (err) {
    ctx.log.warn({ err: String(err) }, '#limpar: não consegui listar o grupo');
  }
  if (!members.length) {
    await ctx.reply('⚠️ Não consegui a lista de membros do grupo agora, então não apaguei nada. Tente de novo em alguns minutos.');
    return;
  }
  const real = await realPhones(ctx, members);
  const unknown = real.filter((p) => !p).length;
  if (unknown > members.length * 0.1) {
    await ctx.reply(`⚠️ Não sei o telefone de ${unknown} dos ${members.length} membros, então não dá para ter certeza de quem saiu. Não apaguei nada.`);
    return;
  }
  const phones = [...members.map((m) => digits(m.phone)), ...real];
  const ids = members.flatMap((m) => [m.lid, m.jid].filter((x): x is string => !!x));
  await trackDepartures(ctx, [], 0, ids, phones);
  await trackFormerMembers(ctx, phones);
  const n = await purgeDeparted(ctx, 0);
  await ctx.reply(
    n
      ? `🧹 Pronto! Apaguei os dados de ${n} ${n === 1 ? 'pessoa que já saiu' : 'pessoas que já saíram'} do grupo (aniversário, Instagram, estado civil e outros cadastros).`
      : '🧹 Tudo limpo: não achei dados de ninguém que já saiu do grupo.',
  );
}

/** Boas-vindas: quando alguém entra no grupo, pede a apresentação. Função do núcleo. */
export const boasvindas: BotModule = {
  id: 'boasvindas',
  jobs: [{ name: 'membros-novos', cron: '*/5 * * * *', run: checkMembers }],
  async handle(ctx, msg) {
    if (msg.type === 'join') {
      await greet(ctx, msg);
      return true;
    }
    if (msg.type !== 'text') return false;
    if (/^#limpar\s*$/.test(msg.text.trim())) {
      await cleanNow(ctx, msg);
      return true;
    }
    // #ativarboasvindas / #desativarboasvindas (também "#ativar boas vindas", "#ligarboasvindas"...).
    const toggle = /^[#!](ativar|desativar|ligar|desligar) ?boas[-\s]?vindas(?![\p{L}\p{N}])/iu.exec(msg.text.trim());
    if (toggle) {
      await command(ctx, msg, /^(ativar|ligar)$/i.test(toggle[1]!) ? 'ligar' : 'desligar');
      return true;
    }
    const m = /^[#!]boas[-\s]?vindas(?![\p{L}\p{N}])[\s:]*([\s\S]*)$/iu.exec(msg.text.trim());
    if (!m) return false;
    await command(ctx, msg, m[1] ?? '');
    return true;
  },
};
