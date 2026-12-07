/**
 * Lista oficial de alimentos dos admins (tabela splinter_foods), que manda mais que a IA:
 * #saudavel nome  - o alimento passa a contar como saudável no #comida
 * #naosaudavel nome - o alimento passa a ser recusado no #comida
 * #saudaveis - mostra a lista
 * Vale para todas as competições do grupo que estão rodando ou marcadas (oficial e aberta).
 */
import type { BotContext, InboundMessage } from '../../core/types.js';
import type { SplinterRepo } from './repo.js';
import * as M from './messages.js';

type Verdict = 'saudavel' | 'nao_saudavel';

async function targets(ctx: BotContext, repo: SplinterRepo) {
  const chs = await repo.activeChallenges(ctx.bot.id);
  const scheduled = await repo.scheduledChallenge(ctx.bot.id);
  if (scheduled && !chs.some((c) => c.id === scheduled.id)) chs.push(scheduled);
  if (!chs.length) {
    const last = await repo.currentChallenge(ctx.bot.id);
    if (last) chs.push(last);
  }
  return chs;
}

export async function setFoods(ctx: BotContext, repo: SplinterRepo, msg: InboundMessage, verdict: Verdict, names: string[]) {
  const cmd = verdict === 'saudavel' ? '#saudavel' : '#naosaudavel';
  if (!(await ctx.isAdmin(msg.senderPhone))) return ctx.reply(M.onlyAdmin('mudar a lista de alimentos'));
  if (!names.length) return ctx.reply(`ℹ️ Escreva o alimento depois do comando. Ex.: ${cmd} tapioca (vários: ${cmd} tapioca, cuscuz)`);
  const chs = await targets(ctx, repo);
  if (!chs.length) return ctx.reply('ℹ️ Não há competição neste grupo para guardar a lista de alimentos.');
  for (const ch of chs) for (const name of names) await repo.setFood(ch.id, name, verdict);
  const list = names.map((n) => `*${n}*`).join(', ');
  return ctx.reply(
    verdict === 'saudavel'
      ? `🥗 Anotado! ${list} agora conta como alimentação saudável no #comida.`
      : `🍟 Anotado! ${list} agora não conta como alimentação saudável no #comida.`,
  );
}

export async function listFoods(ctx: BotContext, repo: SplinterRepo) {
  const ch = (await targets(ctx, repo))[0];
  const foods = ch ? await repo.foods(ch.id) : [];
  const of = (v: Verdict) => foods.filter((f) => f.verdict === v).map((f) => f.name).join(', ') || '(nenhum)';
  return ctx.reply(
    [
      '🥗 *Lista de alimentos dos admins* (vale mais que a IA no #comida)',
      '',
      `✅ Saudáveis: ${of('saudavel')}`,
      `❌ Não saudáveis: ${of('nao_saudavel')}`,
      '',
      'Admins: #saudavel nome / #naosaudavel nome mudam a lista.',
    ].join('\n'),
  );
}
