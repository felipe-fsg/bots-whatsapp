import type { BotContext, BotModule, InboundMessage } from '../../core/types.js';
import { local } from '../../core/time.js';

/** Personagem padrão de um grupo de conversa, até alguém escolher outro com #mascote. */
const TURMA_PERSONA =
  'Você é o Mascote da Turma, o amigo animado de um grupo de WhatsApp de amigos que conversam e marcam rolês. Fale de um jeito descontraído e caloroso, com humor leve, como um amigo que adora juntar a galera. Chame as pessoas de "turma" ou "galera". Escreva em português do Brasil, em mensagens curtas. Use somente nomes e números dos dados fornecidos, nunca invente. Nunca critique ou exponha ninguém pelo nome. Formatação de WhatsApp: *negrito* com um asterisco só, sem títulos com # e sem links. Pode usar alguns emojis (🎉🍻😄📅).';

export function helpText(mascot: string): string {
  return [
    `🎭 *Comandos do ${mascot}*`,
    '',
    '• #resumo - o que rolou no grupo hoje (#resumo ontem para o dia anterior)',
    '• #agenda - próximos rolês do grupo',
    '• #comparecer nome do evento - confirma sua presença',
    '• #desistir nome do evento - tira seu nome da lista',
    '• #detalhar nome do evento - mostra os detalhes do evento e quem vai',
    '• #motivação - uma palavra do mascote para você',
    '• ?pesquisa + o que procurar - pesquisa na internet. Ex.: ?pesquisa restaurantes de sushi na Liberdade',
    '• #insta @usuario - coloca seu Instagram na lista do grupo (#removeinsta tira, #listainsta mostra todos)',
    '• #estadocivil + sua situação - entra na lista da #pista, que mostra o estado civil da galera',
    '• #engajamento - ranking de quem mais manda mensagens no grupo',
    '• #quem + pergunta - sorteia alguém do grupo. Ex.: #quem vai mandar um ifood pra mim?',
    '• #tarot + pergunta (opcional) - o mascote tira 3 cartas e lê a sua sorte (1 por dia). Ex.: #tarot vou passar no concurso?',
    '• #piadas + tema (opcional) - o mascote conta uma piada (não repete as últimas 30). Ex.: #piadas de futebol',
    '• #datealeatorio - sorteia um casal do grupo para um date (de brincadeira)',
    '• #shippar - o mascote lê a conversa dos últimos dias e aponta os 3 casais com mais química (não repete casal por 50 rodadas)',
    '• #orientação + a sua - opcional, para o #datealeatorio e o #shippar acertarem quem combina. Ex.: #orientação mulher bi (#orientação remover apaga)',
    '• #nascimento + data - registra seu aniversário para ganhar parabéns no dia (ano opcional). Ex.: #nascimento 15/03 (#aniversariantes mostra os do mês, #aniversarios mostra todos)',
    '• #horoscopo - o horóscopo do dia do seu signo (1 por dia). Ou de outro signo: #horoscopo leão',
    `• Para conversar com o mascote, comece a mensagem com "${mascot.split(' ').pop()}"`,
    '',
    '🛡️ *Admins*',
    '• #agendar - responda à sugestão do rolê (ou: #agendar Nome / 15/11 19h / Local)',
    '• #cancelarevento nome do evento',
    '• #detalhar nome do evento / texto - põe os detalhes do evento (ou o texto nas linhas de baixo; também vale para quem organiza)',
    '• #vagas nome do evento / 20 - muda o limite de vagas ("indefinido" tira o limite). Ao agendar, dá para pôr junto: #agendar Nome / 15/11 19h / Local / 20 vagas. Lotou, quem confirma vai para a lista de espera e entra sozinho se alguém desistir',
    '• #removerconfirmado pessoa / evento - tira da lista quem confirmou mas não vai (ou responda à mensagem da pessoa, ou marque com @)',
    '• #ativarlembretes / #desativarlembretes - liga ou desliga os lembretes da agenda (segunda às 9h; na semana do evento, todo dia às 9h, marcando todo mundo)',
    '• #comunidade - mostra se o grupo é de uma Comunidade do WhatsApp; #ativarcomunidade / #desativarcomunidade postam os lembretes da agenda, com os detalhes, também no grupo de avisos (o bot precisa ser admin da comunidade)',
    '• #mascote Nome do personagem - troca o mascote (#mascote padrão volta ao original)',
    '• #boasvindas - mostra ou troca a mensagem para quem entra no grupo',
    '• #limpar - apaga na hora os dados (aniversário, Instagram e outros cadastros) de quem já saiu do grupo. Sem o comando, isso acontece sozinho 48 h depois da saída',
    '• #ativarboasvindas / #desativarboasvindas - liga ou desliga a mensagem automática para quem entra no grupo',
    '• #promover @pessoa / #demover @pessoa - dá ou tira a função de admin do bot (#admins lista)',
    '• #suporte + o problema ou a melhoria - manda o pedido para a equipe do bot resolver',
    '• #ban - respondendo à mensagem de alguém, tira a pessoa do grupo',
    '• #superban - respondendo à mensagem de alguém, marcando com @ ou com o número (#superban 11 99999-8888, bom para usar no grupo dos admins da comunidade sem expor a pessoa; respondendo à lista do #semgrupo, bane todos com #sim), tira a pessoa de todos os grupos da Comunidade do WhatsApp em que o bot é admin (de todos, se o bot for admin da comunidade)',
    '• #semgrupo - lista quem está na Comunidade do WhatsApp mas não entrou em nenhum grupo dela; #removersemgrupo tira essas pessoas da comunidade (pede #sim; o bot precisa ser admin da comunidade e estar em todos os grupos)',
    '• #fechargrupo / #abrirgrupo - só admins mandam mensagens / libera para todos',
    '• #ativarBAN / #desativarBAN - aviso semanal de quem está sumido há 7 dias (sai do grupo depois do 3º aviso)',
    '• #sumidos - (admins) mostra quem seria avisado agora, sem avisar ninguém',
    '• #carrodoban - (admins) roda agora a verificação de sumidos e aplica os avisos (e remoções)',
    '• #curiar / #nãocuriar - liga ou desliga o pedido de fotos às 10h, 15h e 21h',
  ].join('\n');
}

async function motivate(ctx: BotContext, msg: InboundMessage): Promise<void> {
  const name = (await ctx.nameOf(msg.senderPhone)) || msg.pushName || 'você';
  const hour = local(ctx.now(), ctx.timezone).hour;
  let text = '';
  try {
    text = await ctx.ai.text(
      `${name} mandou #motivação no grupo agora, às ${hour}h, pedindo uma palavra de ânimo. Escreva 2 a 4 linhas só para essa pessoa, chamando pelo nome, do seu jeito. Adapte ao horário e evite frases prontas.`,
      { system: (await ctx.mascot()).persona, temperature: 1 },
    );
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'IA falhou na motivação');
  }
  await ctx.reply(text.replace(/\*\*/g, '*').trim() || `✨ ${name}, hoje é dia de fazer acontecer!`);
}

/** Bot de grupo de conversa: usa as funções do núcleo (agenda, resumo, mascote) e estes comandos. */
export const geral: BotModule = {
  id: 'geral',
  defaultMascot: { name: 'Mascote da Turma', persona: TURMA_PERSONA },
  async handle(ctx, msg) {
    if (msg.type !== 'text') return;
    const t = msg.text.trim();
    if (/^[#!](ajuda|comandos)\b/i.test(t)) return ctx.reply(helpText((await ctx.mascot()).name));
    if (/^[#!]motiva(c|ç)(a|ã)o(?![\p{L}\p{N}])/iu.test(t)) return motivate(ctx, msg);
  },
};
