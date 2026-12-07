import type { BotContext, BotModule, InboundMessage } from '../../core/types.js';
import { distanceM } from '../../core/geo.js';
import { samePhone } from '../../core/phone.js';
import { br, local, localDay, localTime } from '../../core/time.js';
import { SplinterRepo } from './repo.js';
import {
  POSE_TAG,
  REASONS,
  applyFoodVerdict,
  applyPoseVerdict,
  decide,
  findDisabledRule,
  findRule,
  findRuleLoose,
  hashtags,
  inPeriod,
  parseCommand,
  parseVerdict,
  weekLimit,
  type Command,
  type Decision,
} from './rules.js';
import * as M from './messages.js';
import * as P from './prompts.js';
import { displayName, type Challenge, type Participant, type Rule } from './types.js';
import { splinterJobs } from './jobs.js';
import { activitiesText, toggleActivities } from './atividades.js';
import { rememberPhoto, rememberTag, takePhoto, takeTag } from './pendentes.js';
import { answerReset, askReset, togglePause } from './controle.js';
import { selfEnroll, toggleCongrats, toggleOpen } from './aberta.js';
import { listFoods, setFoods } from './alimentos.js';
import { answerFacao, askFacao, enroll, extend, remove, startCompetition } from './gestao.js';

export const splinter: BotModule = {
  id: 'splinter',
  defaultMascot: { name: 'Mestre Splinter', persona: P.SPLINTER_PERSONA },
  jobs: splinterJobs,
  async handle(ctx, msg) {
    const repo = new SplinterRepo(ctx.sql);
    const command = msg.type === 'text' ? parseCommand(msg.text) : null;

    if (command) {
      // estes valem para todo mundo do grupo, com ou sem desafio rolando
      if (command.type === 'motivacao') return motivate(ctx, repo, msg);
      if (command.type === 'alimento') return answerFood(ctx, repo, await repo.currentChallenge(ctx.bot.id), command.food);
      if (command.type === 'ajuda') return ctx.reply(M.helpText());
      // competição aberta: funcionam mesmo sem desafio cadastrado
      if (command.type === 'monitorar') return toggleOpen(ctx, repo, msg, command.on);
      if (command.type === 'ficargostoso') return selfEnroll(ctx, repo, msg);
      if (command.type === 'parabens') return toggleCongrats(ctx, repo, msg, command.on);
      if (command.type === 'definiralimento') return setFoods(ctx, repo, msg, command.verdict, command.names);
      if (command.type === 'alimentos') return listFoods(ctx, repo);
      if (command.type === 'iniciar') return startCompetition(ctx, repo, msg, command.args);
      let ch = await repo.currentChallenge(ctx.bot.id);
      // com a competição aberta rolando e uma de verdade marcada, #inscrever e #remover valem para a marcada
      if (ch?.open_mode && (command.type === 'inscrever' || command.type === 'remover')) ch = (await repo.scheduledChallenge(ctx.bot.id)) ?? ch;
      if (!ch && command.type === 'regras') return ctx.reply(M.noChallengeRules());
      if (ch) await runCommand(ctx, repo, ch, msg, command);
      return;
    }

    const chs = await repo.activeChallenges(ctx.bot.id);
    if (!chs.length) {
      if (msg.type === 'image' && hashtags(msg.text).length) ctx.log.info({ bot: ctx.bot.id, tags: hashtags(msg.text) }, 'splinter: foto com hashtag, mas sem desafio ativo');
      return;
    }
    if (msg.type === 'image') {
      if (hashtags(msg.text).includes(POSE_TAG)) return postPose(ctx, repo, chs, msg);
      if (msg.editOf) return editedCaption(ctx, repo, chs, msg);
      return checkinPhoto(ctx, repo, chs, msg);
    }
    if (msg.type === 'location') return checkinLocation(ctx, repo, chs, msg);
    if (msg.type === 'text') return lateHashtag(ctx, repo, chs, msg);
  },
};

/** Categoria da legenda: hashtag exata ou, se não houver, uma variação clara (#treinos, #treinei). */
function ruleOf(text: string, rules: Rule[]): { rule?: Rule; off?: Rule } {
  const rule = findRule(text, rules);
  if (rule) return { rule };
  const off = findDisabledRule(text, rules);
  if (off) return { off };
  const loose = findRuleLoose(text, rules);
  return loose?.active ? { rule: loose } : loose ? { off: loose } : {};
}

/** Regras de cada desafio ativo (oficial primeiro, depois a competição aberta). */
async function rulesOf(repo: SplinterRepo, chs: Challenge[]): Promise<Rule[][]> {
  return Promise.all(chs.map((ch) => repo.rules(ch.id)));
}

function hasCategory(text: string, rules: Rule[][]): boolean {
  return rules.some((r) => {
    const { rule, off } = ruleOf(text, r);
    return Boolean(rule || off);
  });
}

type AiMemo = Map<string, Promise<{ verdict: string; analysis: string }>>;

/**
 * Foto de check-in. `caption` é de onde vem a hashtag: a legenda da própria foto ou
 * uma mensagem mandada logo antes/depois (ou em resposta à foto), ou a legenda editada.
 * Com a competição oficial e a aberta rodando juntas, a mesma foto vale nas duas (para quem
 * está inscrito em cada uma) e o bot responde uma vez só, pela oficial se a pessoa estiver nela.
 */
async function checkinPhoto(ctx: BotContext, repo: SplinterRepo, chs: Challenge[], msg: InboundMessage, caption = msg.text) {
  const allRules = await rulesOf(repo, chs);
  let text = caption;
  if (caption === msg.text) {
    // Hashtag mandada numa mensagem logo antes da foto? (se a foto já tem, a de antes é descartada)
    const tag = takeTag(ctx.bot.id, msg.senderPhone, msg.timestamp);
    if (tag && !hasCategory(caption, allRules)) text = tag;
    // foto sem hashtag guardada antes desta não pega carona numa hashtag que vier depois
    if (hasCategory(text, allRules)) takePhoto(ctx.bot.id, msg.senderPhone, msg.timestamp);
  }
  if (!hasCategory(text, allRules)) {
    // foto sem hashtag de categoria é conversa normal, mas a hashtag pode vir logo depois
    if (msg.senderPhone) rememberPhoto(ctx.bot.id, msg);
    ctx.log.info({ bot: ctx.bot.id, sender: msg.senderPhone ? `…${msg.senderPhone.slice(-4)}` : '', tags: hashtags(caption) }, 'splinter: foto sem hashtag de categoria');
    return;
  }

  const ai: AiMemo = new Map();
  let answer: string | null | undefined;
  for (const [i, ch] of chs.entries()) {
    const r = await checkinOne(ctx, repo, ch, allRules[i]!, msg, text, ai);
    if (r !== undefined && answer === undefined) answer = r;
  }
  if (answer === undefined) return ctx.reply(M.notEnrolled(msg.pushName, chs.some((c) => c.open_mode)));
  if (answer) await ctx.reply(answer);
}

/**
 * Check-in da foto num desafio. Devolve undefined se a pessoa não está inscrita nele;
 * senão, o texto da resposta (ou null quando não precisa responder).
 */
async function checkinOne(
  ctx: BotContext,
  repo: SplinterRepo,
  ch: Challenge,
  rules: Rule[],
  msg: InboundMessage,
  caption: string,
  ai: AiMemo,
): Promise<string | null | undefined> {
  const { rule, off } = ruleOf(caption, rules);
  const participant = await repo.participantByPhone(ch.id, msg.senderPhone);
  if (!participant?.active) return undefined;
  if (!rule && !off) return null; // hashtag de uma categoria que só existe na outra competição
  if (!rule) return M.activityOff(msg.pushName, off!.category);
  if (ch.paused) return M.paused(msg.pushName);
  const day = localDay(msg.timestamp, ch.timezone);
  if (!inPeriod(day, localTime(msg.timestamp, ch.timezone), ch)) return M.outOfPeriod(msg.pushName, ch.checkin_deadline);

  const sha = msg.image?.sha256 ?? '';
  let d: Decision = decide(rule, ch, {
    duplicatePhoto: await repo.photoUsed(ctx.bot.id, sha, msg.id),
    sameDay: await repo.countSameDay(ch.id, participant.id, rule.category, day),
    sameWeek: weekLimit(rule, ch) > 0 ? await repo.countCategoryWeek(ch.id, participant.id, rule.category, day) : 0,
  });

  // a IA olha a foto uma vez só, mesmo que ela valha nas duas competições
  let analysis: string | null = null;
  if (d.status === 'valido' && ch.ai_photo_check && rule.kind === 'comida') {
    if (!ai.has('comida')) ai.set('comida', judgeFood(ctx, repo, ch, msg));
    const v = await ai.get('comida')!;
    d = applyFoodVerdict(d, v.verdict as 'SAUDAVEL' | 'NAO_SAUDAVEL' | 'DUVIDA');
    analysis = v.analysis;
  } else if (d.status === 'valido' && ch.ai_photo_check && ch.require_pose && rule.kind === 'pose') {
    const pose = await repo.poseOfDay(ch.id, day);
    if (!pose?.image) {
      d = { ...d, status: 'em_revisao', reason: REASONS.poseMissing };
    } else {
      if (!ai.has('pose')) ai.set('pose', judgePose(ctx, { title: pose.title, image: pose.image, mime: pose.image_mime }, msg));
      const v = await ai.get('pose')!;
      d = applyPoseVerdict(d, v.verdict as 'MESMA_POSE' | 'POSE_DIFERENTE' | 'DUVIDA');
      analysis = v.analysis;
    }
  }

  const saved = await repo.insertCheckin({
    challengeId: ch.id,
    participantId: participant.id,
    rule,
    msgId: msg.id,
    sentAt: msg.timestamp,
    day,
    ...d,
    sha256: sha,
    aiAnalysis: analysis,
  });
  if (!saved) {
    ctx.log.info({ bot: ctx.bot.id, messageId: msg.id, challenge: ch.id }, 'splinter: check-in desta foto já registrado');
    return null;
  }

  if (d.status !== 'valido' || ch.confirm_valid) {
    return M.photoReply({
      name: displayName(participant),
      category: rule.category,
      ...d,
      aiWhy: analysis?.replace(/^[A-Z_]+ - /, '') ?? '',
      ch,
      weekLimit: weekLimit(rule, ch),
    });
  }
  return null;
}

/**
 * Mensagem de texto com hashtag de categoria: junta com a foto que a pessoa mandou
 * sem hashtag (respondendo à foto, ou logo depois dela). Sem foto ainda, guarda a
 * hashtag por alguns minutos para a foto que vier em seguida.
 */
async function lateHashtag(ctx: BotContext, repo: SplinterRepo, chs: Challenge[], msg: InboundMessage) {
  if (!msg.senderPhone || msg.text.length > 80) return;
  if (!hasCategory(msg.text, await rulesOf(repo, chs))) return;

  if (msg.quoted) {
    const author = await ctx.contacts.phoneOf(msg.quoted.participant, msg.chatJid);
    if (author && !samePhone(author, msg.senderPhone)) return; // foto de outra pessoa
    const cached = takePhoto(ctx.bot.id, msg.senderPhone, msg.timestamp, msg.quoted.messageId);
    if (cached) return checkinPhoto(ctx, repo, chs, cached, msg.text);
    if (msg.quoted.image) {
      const photo: InboundMessage = { ...msg, id: msg.quoted.messageId, type: 'image', image: { sha256: msg.quoted.image.sha256, mime: 'image/jpeg' } };
      return checkinPhoto(ctx, repo, chs, photo, msg.text);
    }
    return;
  }

  const photo = takePhoto(ctx.bot.id, msg.senderPhone, msg.timestamp);
  if (photo) return checkinPhoto(ctx, repo, chs, photo, msg.text);
  rememberTag(ctx.bot.id, msg.senderPhone, msg.text, msg.timestamp);
}

/** A pessoa editou a legenda da foto para pôr a hashtag. */
async function editedCaption(ctx: BotContext, repo: SplinterRepo, chs: Challenge[], msg: InboundMessage) {
  const original = takePhoto(ctx.bot.id, msg.senderPhone, msg.timestamp, msg.editOf);
  const photo: InboundMessage = original ?? { ...msg, id: msg.editOf! };
  return checkinPhoto(ctx, repo, chs, photo, msg.text);
}

async function judgeFood(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage) {
  if (!msg.image?.data) return { verdict: 'DUVIDA', analysis: 'DUVIDA - Foto não recebida' };
  try {
    const answer = await ctx.ai.vision(P.foodPhotoPrompt(await repo.foods(ch.id)), [{ data: msg.image.data, mime: msg.image.mime }]);
    const { verdict, why } = parseVerdict(answer, ['SAUDAVEL', 'NAO_SAUDAVEL', 'DUVIDA'] as const, 'DUVIDA');
    return { verdict: verdict as string, analysis: `${verdict} - ${why}` };
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'IA falhou ao analisar prato');
    return { verdict: 'DUVIDA', analysis: 'DUVIDA - IA indisponível' };
  }
}

async function judgePose(ctx: BotContext, pose: { title: string; image: Buffer; mime: string | null }, msg: InboundMessage) {
  if (!msg.image?.data) return { verdict: 'DUVIDA', analysis: 'DUVIDA - Foto não recebida' };
  try {
    const answer = await ctx.ai.vision(P.posePrompt(pose.title), [
      { data: pose.image, mime: pose.mime ?? 'image/jpeg' },
      { data: msg.image.data, mime: msg.image.mime },
    ]);
    const { verdict, why } = parseVerdict(answer, ['MESMA_POSE', 'POSE_DIFERENTE', 'DUVIDA'] as const, 'DUVIDA');
    return { verdict: verdict as string, analysis: `${verdict} - ${why}` };
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'IA falhou ao comparar pose');
    return { verdict: 'DUVIDA', analysis: 'DUVIDA - IA indisponível' };
  }
}

/** Localização depois do #treino: valida o treino esperando localização em cada competição; responde uma vez. */
async function checkinLocation(ctx: BotContext, repo: SplinterRepo, chs: Challenge[], msg: InboundMessage) {
  let answered = false;
  for (const ch of chs) {
    const text = await locationOne(ctx, repo, ch, msg);
    if (text && !answered) {
      answered = true;
      await ctx.reply(text);
    }
  }
}

async function locationOne(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage): Promise<string | null> {
  if (!msg.location) return null;
  const participant = await repo.participantByPhone(ch.id, msg.senderPhone);
  if (!participant) return null;
  const since = new Date(msg.timestamp.getTime() - ch.location_window_min * 60_000);
  const pending = await repo.pendingLocation(ch.id, participant.id, since);
  if (!pending) return null; // localização sem treino esperando: conversa normal

  const { lat, lng } = msg.location;
  const own = (await repo.places(ch.id, participant.id))
    .map((p) => ({ name: p.name, distance: distanceM(lat, lng, p.lat, p.lng) }))
    .sort((a, b) => a.distance - b.distance)[0];

  let place = own && own.distance <= ch.location_radius_m ? own : null;
  if (!place) {
    try {
      const found = (await ctx.places.nearby(lat, lng, ch.location_radius_m, ch.place_types))
        .map((p) => ({ name: p.name, distance: distanceM(lat, lng, p.lat, p.lng) }))
        .sort((a, b) => a.distance - b.distance)[0];
      if (found && found.distance <= ch.location_radius_m) place = found;
    } catch (err) {
      ctx.log.warn({ err: String(err) }, 'Google Places falhou');
    }
  }

  await repo.setLocationResult(pending.id, place);
  const name = displayName(participant);
  return place ? M.locationOk(name, place.name, place.distance, pending.points) : M.locationNoPlace(name);
}

async function postPose(ctx: BotContext, repo: SplinterRepo, chs: Challenge[], msg: InboundMessage) {
  const ch = chs[0]!;
  if (!(await ctx.isAdmin(msg.senderPhone))) return ctx.reply(M.onlyAdmin('cadastrar a pose do dia'));
  const title = msg.text.replace(/#posedodia/gi, '').trim();
  // a pose vale para as duas competições, se estiverem rodando juntas
  for (const c of chs) {
    await repo.addPose({
      challengeId: c.id,
      day: localDay(msg.timestamp, c.timezone),
      title: title || 'Pose do dia',
      image: msg.image?.data,
      mime: msg.image?.mime,
      postedBy: msg.pushName,
      msgId: msg.id,
    });
  }
  const poseRule = (await repo.rules(ch.id)).find((r) => r.kind === 'pose');
  if (poseRule && !poseRule.active) {
    return ctx.reply(`🐀 Guardei a pose do dia${title ? ` (${title})` : ''}, mas a atividade ${poseRule.category} está desativada e não vale ponto. Para ligar: #ativar ${poseRule.hashtag.replace(/^#/, '')}`);
  }
  const poseTag = poseRule?.hashtag ?? '#pose';
  await ctx.reply(
    `🐀 A pose do dia está lançada, meus alunos!${title ? ` (${title})` : ''}\nImitem a foto acima e mandem com ${poseTag} até ${ch.checkin_deadline}.`,
  );
}

const PARTICIPANT_COMMANDS = new Set<Command['type']>(['ranking', 'equipes', 'regras', 'atividades']);

async function runCommand(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage, cmd: Command) {
  // quem não está inscrito recebe a orientação para falar com um admin (admins podem ver tudo)
  // com as duas competições rodando, quem está em qualquer uma delas pode ver
  const others = ch.status === 'ativo' ? (await repo.activeChallenges(ctx.bot.id)).filter((c) => c.id !== ch.id) : [];
  if (PARTICIPANT_COMMANDS.has(cmd.type) && !(await ctx.isAdmin(msg.senderPhone))) {
    let p = await repo.participantByPhone(ch.id, msg.senderPhone);
    for (const o of others) if (!p?.active) p = await repo.participantByPhone(o.id, msg.senderPhone);
    if (!p?.active) {
      if (cmd.type === 'regras') return ctx.reply(`${M.rulesText(ch, await repo.rules(ch.id))}\n\n${M.notEnrolled(msg.pushName, ch.open_mode)}`);
      return ctx.reply(M.notEnrolled(msg.pushName, ch.open_mode || others.some((o) => o.open_mode)));
    }
  }
  if (ch.open_mode && (cmd.type === 'equipes' || cmd.type === 'equipe')) {
    return ctx.reply('ℹ️ Na competição aberta não tem duplas nem equipes: cada um pontua por si. Veja o ranking com #ranking.');
  }
  switch (cmd.type) {
    case 'ranking':
      return showRanking(ctx, repo, [ch, ...others]);
    case 'equipes':
      return ctx.reply(M.teamRankingText(ch.name, await repo.teamRanking(ch.id, ch.team_bonus_points)));
    case 'regras':
      return ctx.reply(M.rulesText(ch, await repo.rules(ch.id)));
    case 'meulocal':
      return saveOwnPlace(ctx, repo, ch, msg, cmd.name);
    case 'atividades':
      return ctx.reply(activitiesText(ch, await repo.rules(ch.id)));
    case 'ativar': {
      // o limite semanal vale também para o campeonato marcado que ainda não começou
      const scheduled = await repo.scheduledChallenge(ctx.bot.id);
      return toggleActivities(ctx, repo, ch, msg, cmd.on, cmd.names, scheduled && scheduled.id !== ch.id ? [...others, scheduled] : others);
    }
    case 'pausar':
      return togglePause(ctx, repo, ch, msg, cmd.on);
    case 'reiniciar':
      return askReset(ctx, repo, ch, msg);
    case 'confirmar':
      if (await answerFacao(ctx, repo, ch, msg, cmd.yes)) return;
      return answerReset(ctx, repo, ch, msg, cmd.yes);
  }

  // daqui para baixo, só admins
  const what: Record<string, string> = {
    inscrever: 'inscrever participantes',
    pendentes: 'revisar check-ins',
    aprovar: 'revisar check-ins',
    recusar: 'revisar check-ins',
    equipe: 'montar equipes',
    remover: 'remover participantes',
    prorrogar: 'prorrogar a competição',
    facao: 'passar o facão',
  };
  if (!what[cmd.type]) return;
  if (!(await ctx.isAdmin(msg.senderPhone))) return ctx.reply(M.onlyAdmin(what[cmd.type]!));

  switch (cmd.type) {
    case 'inscrever':
      return enroll(ctx, repo, ch, msg, cmd.name);
    case 'pendentes':
      return listReview(ctx, repo, [ch, ...others]);
    case 'aprovar':
    case 'recusar':
      return review(ctx, repo, [ch, ...others], msg, cmd.type === 'aprovar', cmd.note);
    case 'equipe':
      return makeTeam(ctx, repo, ch, msg, cmd.name);
    case 'remover':
      return remove(ctx, repo, ch, msg);
    case 'prorrogar':
      return extend(ctx, repo, ch, cmd.days);
    case 'facao':
      return askFacao(ctx, repo, ch, msg, cmd.keep);
  }
}

async function answerFood(ctx: BotContext, repo: SplinterRepo, ch: Challenge | null, food: string) {
  let text: string;
  try {
    const foods = ch ? await repo.foods(ch.id) : [];
    text = await ctx.ai.text(P.foodQuestionPrompt(food, foods), { search: true, temperature: 0.3 });
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'IA falhou na pergunta de alimento');
    text = '';
  }
  await ctx.reply(`🥗 *${food}*\n${P.whatsappFormat(text || 'Não consegui responder agora. Tente de novo em alguns minutos.')}`);
}

async function motivate(ctx: BotContext, repo: SplinterRepo, msg: InboundMessage) {
  const ch = await repo.activeChallenge(ctx.bot.id);
  const p = ch ? await repo.participantByPhone(ch.id, msg.senderPhone) : null;
  const name = p ? displayName(p) : (await ctx.nameOf(msg.senderPhone)) || msg.pushName || 'jovem guerreiro';
  let facts = 'Não há desafio rolando agora no grupo.';
  if (ch && p) {
    const ranking = await repo.ranking(ch.id);
    const pos = ranking.findIndex((r) => r.name === name);
    const todayCats = (await repo.validCheckins(ch.id, localDay(ctx.now(), ch.timezone), localDay(ctx.now(), ch.timezone)))
      .filter((c) => c.name === name)
      .map((c) => c.category);
    facts = `Desafio ${ch.name} em andamento. ${name} tem ${ranking[pos]?.points ?? 0} pontos (${pos + 1}º de ${ranking.length}). Check-ins válidos hoje: ${todayCats.join(', ') || 'nenhum ainda'}.`;
  } else if (ch) {
    facts = `Desafio ${ch.name} em andamento, mas ${name} não está inscrito.`;
  }
  const hour = local(ctx.now(), ctx.timezone).hour;
  let text = '';
  try {
    text = P.whatsappFormat(await ctx.ai.text(P.motivationPrompt(name, hour, facts), { system: (await ctx.mascot()).persona, temperature: 1 }));
  } catch (err) {
    ctx.log.warn({ err: String(err) }, 'IA falhou na motivação');
  }
  await ctx.reply(text || `🐀 ${name}, o bambu que se curva ao vento não quebra. Um treino de cada vez, meu aluno. 🥋`);
}

async function saveOwnPlace(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage, name: string) {
  const participant = await repo.participantByPhone(ch.id, msg.senderPhone);
  if (!participant) return ctx.reply(M.notEnrolled(msg.pushName, ch.open_mode));
  const loc = msg.quoted?.location;
  if (!loc || !name) {
    return ctx.reply('📍 Para cadastrar seu local de treino, mande sua localização e depois responda a ela com #meulocal Nome do local. Ex.: #meulocal Academia do prédio');
  }
  await repo.addPlace(ch.id, participant.id, name, loc.lat, loc.lng);
  await ctx.reply(`📍 ${displayName(participant)}, guardei *${name}* como seu local de treino. Os próximos treinos ali valem direto.`);
}

/**
 * #ranking: com a competição oficial e o monitoramento de treinos rodando juntos, mostra os dois:
 * primeiro o oficial (que vale prêmio), depois o do monitoramento (todo mundo que entrou e postou).
 */
async function showRanking(ctx: BotContext, repo: SplinterRepo, chs: Challenge[]) {
  const open = chs.find((c) => c.open_mode);
  let official = chs.find((c) => !c.open_mode) ?? null;
  // monitoramento ligado sem campeonato rolando: mostra o oficial marcado (com os inscritos), se houver
  if (open && !official) official = await repo.scheduledChallenge(ctx.bot.id);
  const parts: string[] = [];
  if (official) {
    const title = open ? `Campeonato oficial (vale prêmio): ${official.name}` : official.name;
    const soon = official.status === 'rascunho' ? `\n📅 Começa em ${br(official.starts_on)}.` : '';
    parts.push(M.rankingText(title, await repo.ranking(official.id)) + soon + (official.paused ? M.PAUSED_NOTE : ''));
  } else if (open) {
    parts.push('🏆 *Campeonato oficial (vale prêmio)*\nNenhum rolando agora. Um admin marca com #iniciarcompeticao data dias (ex.: #iniciarcompeticao 10/12 30).');
  }
  if (open) {
    // no monitoramento entra só quem já pontuou; no oficial aparecem todos os inscritos
    const rows = (await repo.ranking(open.id)).filter((r) => r.points > 0);
    parts.push(M.rankingText('Monitoramento de treinos (todo mundo que postou)', rows, 'Ninguém pontuou ainda. Para entrar: #ficargostoso ou #ficargostosa.') + (open.paused ? M.PAUSED_NOTE : ''));
  }
  return ctx.reply(parts.join('\n\n'));
}

async function listReview(ctx: BotContext, repo: SplinterRepo, chs: Challenge[]) {
  const ch = chs[0]!;
  const rows = await repo.inReview(chs.map((c) => c.id));
  if (!rows.length) return ctx.reply('✅ Nenhum check-in em revisão. O dojô está em ordem.');
  const L = [`📝 *Check-ins em revisão* (${rows.length})`];
  rows.slice(0, 20).forEach((r, i) => {
    const when = r.sent_at.toLocaleString('pt-BR', { timeZone: ch.timezone, dateStyle: 'short', timeStyle: 'short' });
    L.push(`${i + 1}. ${r.name} - ${r.category} - ${when}${r.reason ? ` - ${r.reason}` : ''}`);
  });
  if (rows.length > 20) L.push(`... e mais ${rows.length - 20}.`);
  L.push('', 'Para decidir, responda à foto do check-in com #aprovar ou #recusar seguido do motivo.');
  return ctx.reply(L.join('\n'));
}

/** #aprovar / #recusar: vale para o check-in da foto nas duas competições, se ela contou nas duas. */
async function review(ctx: BotContext, repo: SplinterRepo, chs: Challenge[], msg: InboundMessage, approve: boolean, note: string) {
  const rows = msg.quoted ? await repo.checkinsByMessage(chs.map((c) => c.id), msg.quoted.messageId) : [];
  const row = rows[0];
  if (!row) return ctx.reply('⚠️ Não achei esse check-in. Responda direto à foto do participante com #aprovar ou #recusar.');
  const reason = `${approve ? 'Aprovado' : 'Recusado'} por ${msg.pushName}${note ? `: ${note}` : ''}`;
  for (const r of rows) {
    await repo.review(r.id, approve, approve ? Number(r.rule_points ?? r.points) || 0 : 0, reason, msg.senderPhone);
  }
  const points = approve ? Number(row.rule_points ?? row.points) || 0 : 0;
  const day = row.day.split('-').reverse().join('/');
  await ctx.reply(
    approve
      ? `✅ Check-in de *${row.name}* (${row.category}, ${day}) aprovado. +${points} ponto(s). O mestre reconhece seu esforço! 🐀`
      : `❌ Check-in de *${row.name}* (${row.category}, ${day}) recusado.${note ? ` Motivo: ${note}` : ''}`,
  );
}

async function makeTeam(ctx: BotContext, repo: SplinterRepo, ch: Challenge, msg: InboundMessage, name: string) {
  if (!name) return ctx.reply('⚠️ Faltou o nome da equipe. Ex.: #equipe Tartarugas @pessoa1 @pessoa2');
  if (!msg.mentions.length) return ctx.reply('⚠️ Faltou marcar os integrantes com @.');

  const members: Participant[] = [];
  const missing: string[] = [];
  for (const jid of msg.mentions) {
    const phone = await ctx.contacts.phoneOf(jid, msg.chatJid);
    const p = phone ? await repo.participantByPhone(ch.id, phone) : null;
    if (p && !members.some((m) => samePhone(m.phone, p.phone))) members.push(p);
    else if (!p) missing.push(phone ? `+${phone}` : 'uma pessoa marcada');
  }
  if (missing.length) return ctx.reply(`⚠️ Não encontrei: ${missing.join(', ')}. Inscreva antes com #inscrever @pessoa.`);

  const { team, before } = await repo.setTeam(ch.id, name, members.map((m) => m.id));
  const moves = before
    .filter((b) => b.old && b.old.toLowerCase() !== team.name.toLowerCase())
    .map((b) => `${displayName(members.find((m) => m.id === b.id)!)} saiu de ${b.old}`);
  await ctx.reply(
    `🐢 Nasce uma nova equipe no dojô: *${team.name}*\nIntegrantes: ${members.map(displayName).join(' e ')}` +
      (moves.length ? `\n(${moves.join('; ')})` : '') +
      '\nTreinem juntos no mesmo dia para ganhar o bônus de dupla!',
  );
}

export type { Rule };
