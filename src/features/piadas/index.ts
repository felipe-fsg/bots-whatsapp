import { randomInt } from 'node:crypto';
import type { BotContext, BotModule, InboundMessage } from '../../core/types.js';

const MAX_TEMA = 100;
/** Quantas piadas o grupo guarda para não repetir. */
export const GUARDAR = 30;
/** Quantas das últimas vão para a IA como "não repita". */
const MOSTRAR_IA = 15;

/** Piadas prontas, usadas quando a IA falha (ou repete uma que já saiu). */
export const PIADAS_RESERVA: string[] = [
  'O que o pato disse para a pata?\n- Vem quá!',
  'Por que a plantinha não foi atendida no hospital?\n- Porque lá só tinha médico de plantão.',
  'Qual é o contrário de volátil?\n- Vem cá, sobrinho.',
  'Por que o livro de matemática vivia triste?\n- Porque tinha muitos problemas.',
  'O que o tomate foi fazer no banco?\n- Tirar extrato.',
  'Qual é o cúmulo da paciência?\n- Esperar o elevador numa escada rolante.',
  'O que a impressora falou para a outra?\n- Essa folha é sua ou é impressão minha?',
  'Qual é o peixe que caiu do décimo andar?\n- Aaaaaaatum!',
  'O que o zero disse para o oito?\n- Que cinto bonito!',
  'Qual é a fruta que anda de trem?\n- O kiwiiii-uuuu! 🚂',
  'O que o cavalo foi fazer no orelhão?\n- Passar um trote.',
  'Por que a vaca foi para o espaço?\n- Para se encontrar com a Via Láctea. 🐄',
  'Qual é o animal mais antigo do mundo?\n- A zebra, porque ainda é em preto e branco.',
  'O que o café falou para o açúcar?\n- Sem você minha vida é amarga. ☕',
  'Por que o esqueleto não briga com ninguém?\n- Porque ele não tem estômago para isso.',
  'O que o mar disse para a praia?\n- Nada, só deu uma onda. 🌊',
  'Por que o computador foi ao médico?\n- Porque estava com vírus.',
  'Como o elétron atende o telefone?\n- Próton!',
  'Qual é a cidade brasileira que não tem táxi?\n- Uberlândia.',
  'O que o lápis disse para o apontador?\n- Para de rodeio e vai direto ao ponto!',
  'Por que o policial não usa sabonete?\n- Porque ele prefere deter gente.',
  'Sabe por que o Super-Homem usa a cueca por cima da calça?\n- Porque se usasse por baixo ninguém ia ver.',
  'O que o pagodeiro foi fazer na igreja?\n- Cantar pá God. 🎶',
  'Por que o jacaré tirou o filho da escola?\n- Porque ele réptil de ano.',
  'O que o silêncio disse para o barulho?\n- Shhh, deixa que eu falo.',
  'Qual é o rei dos queijos?\n- O reiqueijão. 🧀',
  'O que o canibal vegetariano come?\n- Gente que planta.',
  'Por que a galinha atravessou a rua?\n- Para chegar no Instagram do outro lado. 🐔',
  'Qual é o animal que tem mais de 100 olhos?\n- O piolho... da centopeia de óculos. Ok, essa foi ruim. 😅',
  'Como se chama um dinossauro que não para de dormir?\n- Dinossoneca. 🦖',
];

/** Compara piadas sem ligar para maiúsculas, acentos, pontuação e emojis. */
export function chave(p: string): string {
  return p
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function piadaPrompt(tema: string, recentes: string[]): string {
  return [
    'Alguém pediu uma piada no grupo de WhatsApp.',
    tema ? `Tema pedido: "${tema}". Faça a piada sobre esse tema.` : 'Tema livre: escolha você (trocadilho, pergunta e resposta, situação do dia a dia...).',
    'Conte UMA piada curta e engraçada em português do Brasil, do seu jeito de personagem, no máximo 5 linhas. Pode ser no estilo "pergunta e resposta" ou uma historinha rápida.',
    'Piada para todas as idades: nada de palavrão, sexo, política, religião, racismo, preconceito, gordofobia, violência ou humor que ofenda alguém.',
    'Não cite nomes de pessoas do grupo. Não explique a piada e não escreva introdução longa: no máximo uma frase antes.',
    ...(recentes.length
      ? ['Estas piadas já foram contadas no grupo; NÃO repita nenhuma delas nem a mesma ideia:', ...recentes.map((p) => `- ${p.replace(/\s+/g, ' ')}`)]
      : []),
  ].join('\n');
}

async function recentes(ctx: BotContext): Promise<string[]> {
  const rows = await ctx.sql<{ joke: string }[]>`
    select joke from jokes_told where bot_id = ${ctx.bot.id} order by told_at desc, id desc limit ${GUARDAR}`;
  return rows.map((r) => r.joke);
}

/** Guarda a piada e apaga as que passaram das últimas 30. */
async function guardar(ctx: BotContext, joke: string): Promise<void> {
  await ctx.sql`insert into jokes_told (bot_id, joke) values (${ctx.bot.id}, ${joke})`;
  await ctx.sql`
    delete from jokes_told where bot_id = ${ctx.bot.id} and id not in (
      select id from jokes_told where bot_id = ${ctx.bot.id} order by told_at desc, id desc limit ${GUARDAR}
    )`;
}

/** Sorteia uma piada da reserva que não saiu há pouco (se todas saíram, qualquer uma). */
export function piadaReserva(ja: Set<string>, rand: (n: number) => number = randomInt): string {
  const livres = PIADAS_RESERVA.filter((p) => !ja.has(chave(p)));
  const lista = livres.length ? livres : PIADAS_RESERVA;
  return lista[rand(lista.length)]!;
}

async function contar(ctx: BotContext, _msg: InboundMessage, tema: string): Promise<void> {
  const ultimas = await recentes(ctx);
  const ja = new Set(ultimas.map(chave));

  let piada = '';
  try {
    piada = (
      await ctx.ai.text(piadaPrompt(tema, ultimas.slice(0, MOSTRAR_IA)), {
        system: (await ctx.mascot()).persona,
        temperature: 1,
      })
    )
      .replace(/\*\*/g, '*')
      .trim();
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'IA falhou no #piadas');
  }
  if (!piada || ja.has(chave(piada))) piada = piadaReserva(ja);

  await guardar(ctx, piada);
  await ctx.reply(`😂 ${piada}\n\n🥁 _Tum dum tss!_`);
}

/** #piadas [tema]: o mascote conta uma piada, sem repetir as últimas 30. Só grupos sociais. */
export const piadas: BotModule = {
  id: 'piadas',
  async handle(ctx, msg) {
    if (msg.type !== 'text') return false;
    const m = /^[#!]piadas?(?![\p{L}\p{N}])\s*([\s\S]*)$/iu.exec(msg.text.trim());
    if (!m) return false;
    const tema = m[1]!
      .replace(/^(de|do|da|dos|das|sobre)\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (tema.length > MAX_TEMA) {
      await ctx.reply(`😂 Tema muito longo. Resume em até ${MAX_TEMA} letras. Ex.: #piadas de futebol`);
      return true;
    }
    await contar(ctx, msg, tema);
    return true;
  },
};
