import { br } from '../../core/time.js';
import { REASONS, weekLimit } from './rules.js';
import type { Challenge, Rule } from './types.js';

/** Resposta no grupo depois de uma foto de check-in. */
export function photoReply(p: {
  name: string;
  category: string;
  status: string;
  reason: string;
  points: number;
  aiWhy: string;
  ch: Pick<Challenge, 'max_workouts_week' | 'location_window_min'>;
  weekLimit?: number;
}): string {
  const { name, category, aiWhy } = p;
  switch (p.reason) {
    case REASONS.duplicate:
      return `⚠️ ${name}, essa foto já foi usada antes e não vale ponto.`;
    case REASONS.dailyLimit:
      return `⚠️ ${name}, você já pontuou em ${category} hoje. Só vale uma foto por categoria por dia.`;
    case REASONS.weeklyLimit:
      return `😴 ${name}, você já chegou ao limite de ${p.weekLimit} check-ins de ${category} nesta semana (segunda a domingo). Os outros dias são de descanso, então esse não vale ponto.`;
    case REASONS.foodUnhealthy:
      return `🍟 ${name}, esse prato não conta como alimentação saudável. ${aiWhy} Se discordar, fale com um admin.`;
    case REASONS.foodUnsure:
      return `🔎 ${name}, não consegui confirmar se o prato é saudável. Ele foi para a revisão dos admins.`;
    case REASONS.poseDifferent:
      return `🔎 ${name}, sua foto não parece com a pose de hoje. ${aiWhy} Ela foi para a revisão dos admins.`;
    case REASONS.poseUnsure:
      return `🔎 ${name}, não consegui conferir sua pose. Ela foi para a revisão dos admins.`;
    case REASONS.poseMissing:
      return `🔎 ${name}, a pose de hoje ainda não foi postada pelos admins. Sua foto foi para a revisão deles.`;
  }
  if (p.status === 'aguardando_localizacao') {
    return `📍 ${name}, treino recebido! Agora mande sua localização (clipe > Localização) em até ${p.ch.location_window_min} minutos para validar.`;
  }
  return `✅ ${name}, ${category} registrado! +${p.points} ponto(s).`;
}

export const notEnrolled = (pushName: string, open = false) =>
  open
    ? `🙋 ${pushName || 'Jovem guerreiro'}, você ainda não está na competição. Para entrar, mande *#ficargostoso* ou *#ficargostosa* aqui no grupo e depois mande a foto de novo.`
    : `🙋 ${pushName || 'Jovem guerreiro'}, você ainda não está inscrito no desafio. Para entrar, fale com um dos admins do grupo: mande seu nome aqui e um admin faz sua inscrição.`;

export const outOfPeriod = (pushName: string, deadline: string) =>
  `⏰ ${pushName}, essa foto chegou fora do período ou depois de ${deadline} e não vale ponto.`;

export const locationOk = (name: string, place: string, dist: number, points: number) =>
  `✅ ${name}, treino validado em ${place} (${dist} m). +${points} ponto(s).`;

export const locationNoPlace = (name: string) =>
  `🔎 ${name}, não achei um local de treino perto dessa localização. Seu treino foi para a revisão dos admins.`;

export function rankingText(challengeName: string, rows: { name: string; points: number }[], empty = 'Ninguém inscrito ainda.'): string {
  const lines = positions(rows).map(({ pos, row }) => `${pos}. ${row.name} - ${fmt(row.points)} pts`);
  return `🏆 Ranking - ${challengeName}\n\n${lines.join('\n') || empty}`;
}

export function teamRankingText(challengeName: string, rows: { name: string; members: string; points: number }[]): string {
  const lines = positions(rows).map(({ pos, row }) => `${pos}. ${row.name} (${row.members}) - ${fmt(row.points)} pts`);
  return `👥 Ranking de equipes - ${challengeName}\n\n${lines.join('\n') || 'Nenhuma equipe cadastrada ainda.'}`;
}

/** Empates ficam na mesma posição (1, 2, 2, 4). */
function positions<T extends { points: number }>(rows: T[]): { pos: number; row: T }[] {
  let pos = 0;
  return rows.map((row, i) => {
    if (i === 0 || row.points !== rows[i - 1]!.points) pos = i + 1;
    return { pos, row };
  });
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace('.', ',');
}

export function rulesText(ch: Challenge, rules: Rule[]): string {
  const cats = rules.filter((r) => r.active);
  const food = cats.find((r) => r.kind === 'comida');
  const pose = cats.find((r) => r.kind === 'pose');
  const L: string[] = [];
  L.push(`📋 *Regras - ${ch.name}*`);
  if (ch.open_mode) {
    L.push(`📅 Competição aberta, sem data para acabar. O check-in vale até ${ch.checkin_deadline} do mesmo dia.`);
    L.push('', '📝 *Inscrição*', 'Qualquer pessoa entra a qualquer momento: mande *#ficargostoso* ou *#ficargostosa*.');
  } else {
    L.push(`📅 De ${br(ch.starts_on)} a ${br(ch.ends_on)}. O check-in vale até ${ch.checkin_deadline} do mesmo dia.`);
    L.push('', '📝 *Inscrição*', 'Mande seu nome aqui no grupo. Um admin responde sua mensagem e o bot faz a inscrição.');
  }
  L.push('', '📸 *Como fazer check-in*', 'Mande uma foto com a hashtag da categoria na legenda:');
  for (const r of cats) {
    const lim = weekLimit(r, ch);
    L.push(`• ${r.hashtag} - ${r.category}: ${fmt(r.points)} ponto(s)${lim > 0 ? ` (${lim} dias por semana)` : ''}`);
  }
  L.push('Só vale 1 foto por categoria por dia, e foto repetida não conta.');
  const limited = cats.filter((r) => weekLimit(r, ch) > 0);
  if (limited.length) L.push('A semana vai de segunda a domingo. Os dias sem pontuar nas categorias com limite são de descanso.');
  if (ch.require_location) {
    L.push('', '🏋️ *Treino*');
    if (ch.require_location)
      L.push(
        `• Depois da foto, mande sua localização (clipe > Localização) em até ${ch.location_window_min} minutos. Ela precisa ser de uma academia, parque ou outro local de treino.`,
      );
  }
  if (food && ch.ai_photo_check) {
    L.push('', '🥗 *Alimentação*');
    L.push(`• A IA confere a foto do ${food.hashtag}. Fritura, embutidos (linguiça, bacon, salsicha) e ultraprocessados não valem ponto.`);
    L.push('• Na dúvida, pergunte antes: ? seguido do alimento. Ex.: ?tapioca');
    L.push('• #saudaveis - mostra a lista de alimentos dos admins (ela vale mais que a IA)');
  }
  if (pose) {
    L.push('', '🤸 *Pose do dia*');
    L.push(`• Todo dia um admin posta a foto da pose. Imite a pose e mande sua foto com ${pose.hashtag}.`);
    if (ch.ai_photo_check && ch.require_pose)
      L.push('• A IA compara sua foto com a pose do dia. Se ficar diferente, o check-in vai para revisão dos admins.');
  }
  if (ch.open_mode) {
    L.push('', '🏆 *Destaque do dia*');
    L.push(ch.daily_congrats ? '• Todo dia às 6h o mascote dá os parabéns a quem mais pontuou no dia anterior.' : '• Os parabéns do dia estão desligados pelos admins.');
    L.push('• Sem duplas nem equipes: cada um pontua por si.');
  } else {
    L.push('', '👥 *Equipes*');
    L.push(
      '• Cada dupla soma os pontos dos dois.' +
        (ch.team_bonus_points > 0 ? ` Quando os dois treinam no mesmo dia, a equipe ganha +${fmt(ch.team_bonus_points)} ponto(s).` : ''),
    );
  }
  L.push('', '🔎 *Revisão*');
  L.push('• Check-ins com dúvida ficam "em revisão" e um admin aprova ou recusa. Você recebe o resultado aqui no grupo.');
  L.push('', ...fitnessCommands(ch));
  if (!ch.open_mode || ch.daily_summary || ch.persona_messages) {
    L.push('', '🐀 O Mestre Splinter manda um resumo às 4h e passa por aqui ao longo do dia para acompanhar o treino dos alunos.');
  }
  L.push('', 'Dúvidas ou correção de pontos: fale com um admin.');
  return L.join('\n');
}

export const activityOff = (name: string, category: string) =>
  `⛔ ${name || 'Jovem guerreiro'}, a atividade *${category}* está desativada pelos admins neste momento. Esta foto não vale ponto.`;

export const paused = (name: string) =>
  `⏸️ ${name || 'Jovem guerreiro'}, a competição está pausada pelos admins. Essa foto não vale ponto. Assim que voltar, eu aviso aqui.`;
export const PAUSED_NOTE = '\n\n⏸️ Competição pausada: as fotos não estão valendo ponto agora.';

export const onlyAdmin = (what: string) => `🛡️ Só os admins podem ${what}.`;

/**
 * Comandos do tema fitness (check-in, ranking, competição), para o #regras.
 * Sem desafio (`ch` nulo) mostra como ligar a competição aberta.
 */
export function fitnessCommands(ch: Challenge | null): string[] {
  const open = ch?.open_mode ?? false;
  const L = ['🏋️ *Comandos do desafio*'];
  L.push('• #ficargostoso / #ficargostosa - entra no monitoramento de treinos (competição aberta), a qualquer momento. No campeonato oficial só entra quem um admin inscreve');
  L.push('• #ranking - ranking individual (com o monitoramento ligado junto, mostra os dois: oficial e monitoramento)');
  if (!open) L.push('• #equipes - ranking das equipes');
  L.push('• #atividades - mostra quais atividades estão valendo ponto');
  L.push('• #meulocal Nome - respondendo à sua localização, cadastra seu local de treino');
  L.push('• #regras - estas regras');
  L.push('', '🛡️ *Comandos dos admins*');
  L.push('• #monitorartreinos - liga o monitoramento de treinos (competição aberta: qualquer um entra, pontos individuais, sem duplas). Pode rodar junto com o campeonato oficial; a mesma foto conta nos dois');
  {
    L.push('• #pararmonitoramento - encerra a competição aberta (inscritos e pontos ficam guardados)');
    L.push('• #desativarparabens / #ativarparabens - desliga ou liga os parabéns das 6h para quem mais pontuou no dia anterior');
  }
  L.push('• #inscrever @pessoa - inscreve quem foi marcado (pode marcar várias). Para pôr outro nome no ranking: #inscrever @pessoa Nome Sobrenome');
  L.push('• #remover @pessoa - tira da competição (o histórico fica guardado; volta com #inscrever)');
  if (!open) {
    L.push('• #iniciarcompeticao data dias - marca uma competição nova. Ex.: #iniciarcompeticao 10/12 30 (começa em 10/12 e dura 30 dias)');
    L.push('• #prorrogar dias - estica a competição. Ex.: #prorrogar 7');
    L.push('• #facão N - ficam só os N primeiros do ranking; o bot mostra quem sai e pede #sim (empate com o último que fica não elimina)');
  }
  if (!open) L.push('• #equipe Nome da Equipe @pessoa1 @pessoa2 - monta ou troca uma equipe');
  L.push('• #posedodia - mande a foto da pose do dia com essa hashtag (pode escrever o nome da pose junto)');
  L.push('• #saudavel alimento - o alimento passa a contar como saudável no #comida (vários: #saudavel tapioca, cuscuz). #naosaudavel alimento faz o contrário; #saudaveis mostra a lista');
  L.push('• #pendentes - lista os check-ins em revisão');
  L.push('• #aprovar - responda à foto do check-in para aprovar');
  L.push('• #recusar motivo - responda à foto do check-in para recusar. Ex.: #recusar foto sem a pose');
  L.push('• #ativar / #desativar + atividade - liga ou desliga uma atividade. Ex.: #desativar pose, #ativar cardio, #desativar resumo');
  L.push('• #ativar atividade + dias por semana - quantos dias a atividade pontua na semana (segunda a domingo). Ex.: #ativar treino 5. Sem número, valem os 7 dias');
  L.push('• #pausar / #despausar - pausa a competição (fotos não valem ponto) e retoma');
  L.push('• #reiniciar - zera a pontuação da competição (o bot pergunta 3 vezes antes)');
  return L;
}

/** #regras sem nenhum desafio cadastrado. */
export function noChallengeRules(): string {
  return ['📋 *Regras*', 'Não há competição rolando neste grupo agora.', '', ...fitnessCommands(null)].join('\n');
}

/** #ajuda: comandos gerais, que valem a qualquer momento. Os do desafio fitness ficam no #regras. */
export function helpText(): string {
  return [
    '🐀 *Comandos do Mestre Splinter*',
    '',
    '💬 *Para todos, a qualquer momento*',
    '• #motivação - uma palavra do mestre para você',
    '• ?alimento - diz se é saudável. Ex.: ?tapioca',
    '• ?pesquisa + o que procurar - pesquisa na internet. Ex.: ?pesquisa restaurantes de sushi na Liberdade',
    '• #resumo - o que rolou no grupo hoje (#resumo ontem para o dia anterior)',
    '• #agenda - próximos eventos do grupo',
    '• #mascote - mostra quem é o mascote. Para falar com ele, comece a mensagem pelo nome dele',
    '• #comparecer nome do evento - confirma sua presença',
    '• #desistir nome do evento - tira seu nome da lista',
    '• #detalhar nome do evento - mostra os detalhes do evento e quem vai',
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
    '',
    '🏋️ *Desafio fitness*',
    '• #regras - regras do desafio e todos os comandos de check-in, ranking e competição',
    '',
    '🛡️ *Admins*',
    '• #agendar - responda à sugestão de evento (ou: #agendar Nome / 15/11 19h / Local)',
    '• #cancelarevento nome do evento',
    '• #detalhar nome do evento / texto - põe os detalhes do evento (ou o texto nas linhas de baixo; também vale para quem organiza)',
    '• #vagas nome do evento / 20 - muda o limite de vagas ("indefinido" tira o limite). Ao agendar, dá para pôr junto: #agendar Nome / 15/11 19h / Local / 20 vagas. Lotou, quem confirma vai para a lista de espera e entra sozinho se alguém desistir',
    '• #removerconfirmado pessoa / evento - tira da lista quem confirmou mas não vai (ou responda à mensagem da pessoa, ou marque com @)',
    '• #ativarlembretes / #desativarlembretes - liga ou desliga os lembretes da agenda (segunda às 9h; na semana do evento, todo dia às 9h, marcando todo mundo)',
    '• #comunidade - mostra se o grupo é de uma Comunidade do WhatsApp; #ativarcomunidade / #desativarcomunidade postam os lembretes da agenda, com os detalhes, também no grupo de avisos (o bot precisa ser admin da comunidade)',
    '• #mascote Nome do personagem - troca o mascote (#mascote padrão volta ao Mestre Splinter)',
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
