import { foldCommand } from '../../core/commands.js';
import type { Challenge, CheckinStatus, Rule } from './types.js';

/** Hashtags da legenda, em minúsculas e sem acento ('Treino hoje #Treino #Hidratação' -> ['#treino', '#hidratacao']). */
export function hashtags(text: string): string[] {
  return (text.normalize('NFC').match(/#[\p{L}\p{M}\p{N}_]+/gu) ?? []).map(foldCommand);
}

/** Primeira regra ativa cuja hashtag aparece na legenda. */
export function findRule(text: string, rules: Rule[]): Rule | undefined {
  const tags = new Set(hashtags(text));
  return rules.find((r) => r.active && tags.has(foldCommand(r.hashtag.trim())));
}

/** Regra desativada pelos admins cuja hashtag aparece na legenda (para avisar que não vale ponto). */
export function findDisabledRule(text: string, rules: Rule[]): Rule | undefined {
  const tags = new Set(hashtags(text));
  return rules.find((r) => !r.active && tags.has(foldCommand(r.hashtag.trim())));
}

/** A foto vale para o dia em que foi mandada, até o horário limite, dentro das datas do desafio. */
export function inPeriod(day: string, time: string, ch: Pick<Challenge, 'starts_on' | 'ends_on' | 'checkin_deadline'>): boolean {
  return day >= ch.starts_on && day <= ch.ends_on && time <= ch.checkin_deadline;
}

export interface Counts {
  /** Check-ins não recusados da mesma categoria no mesmo dia. */
  sameDay: number;
  /** Check-ins não recusados da mesma categoria na mesma semana (segunda a domingo). */
  sameWeek: number;
  duplicatePhoto: boolean;
}

export interface Decision {
  status: CheckinStatus;
  reason: string;
  points: number;
}

export const REASONS = {
  duplicate: 'Foto já usada antes',
  dailyLimit: 'Categoria já pontuada hoje',
  weeklyLimit: 'Limite semanal atingido',
  foodUnhealthy: 'IA: prato não saudável',
  foodUnsure: 'IA: não foi possível confirmar',
  poseDifferent: 'IA: pose diferente da pose do dia',
  poseUnsure: 'IA: não foi possível confirmar a pose',
  poseMissing: 'Pose do dia ainda não cadastrada',
  noPlace: 'Nenhum local de treino perto da localização enviada',
  locationLate: 'Localização não enviada no prazo',
} as const;

/** Regras do desafio para uma foto com hashtag válida, de participante inscrito e dentro do prazo. */
/**
 * Quantos check-ins da categoria valem por semana (0 = sem limite). Cada atividade tem o seu,
 * dado no #ativar (#ativar treino 5); sem número, valem os 7 dias.
 */
export function weekLimit(rule: Pick<Rule, 'kind' | 'max_per_week'>, _ch?: unknown): number {
  const n = rule.max_per_week ?? 0;
  return n > 0 && n < 7 ? n : 0;
}

export function decide(rule: Rule, ch: Pick<Challenge, 'require_location' | 'max_workouts_week'>, c: Counts): Decision {
  const limit = weekLimit(rule, ch);
  const weekly = limit > 0 && c.sameWeek >= limit;
  if (c.duplicatePhoto) return { status: 'recusado', reason: REASONS.duplicate, points: 0 };
  if (c.sameDay >= Math.max(1, rule.max_per_day)) return { status: 'recusado', reason: REASONS.dailyLimit, points: 0 };
  if (weekly) return { status: 'recusado', reason: REASONS.weeklyLimit, points: 0 };
  if (rule.kind === 'treino' && ch.require_location) return { status: 'aguardando_localizacao', reason: '', points: rule.points };
  return { status: 'valido', reason: '', points: rule.points };
}

/** Lê a resposta da IA no formato 'VEREDITO: X / MOTIVO: ...'. */
export function parseVerdict<T extends string>(text: string, options: readonly T[], fallback: T): { verdict: T; why: string } {
  const sorted = [...options].sort((a, b) => b.length - a.length); // NAO_SAUDAVEL antes de SAUDAVEL
  const m = text.match(new RegExp(`VEREDITO:\\s*\\**\\s*(${sorted.join('|')})`, 'i'));
  const why = text.match(/MOTIVO:\s*\**\s*(.+)/i)?.[1]?.replace(/\*+$/, '').trim() ?? '';
  return { verdict: (m?.[1]?.toUpperCase() as T) ?? fallback, why: why || 'Sem resposta da IA' };
}

export function applyFoodVerdict(d: Decision, verdict: 'SAUDAVEL' | 'NAO_SAUDAVEL' | 'DUVIDA'): Decision {
  if (verdict === 'SAUDAVEL') return d;
  if (verdict === 'NAO_SAUDAVEL') return { status: 'recusado', reason: REASONS.foodUnhealthy, points: 0 };
  return { ...d, status: 'em_revisao', reason: REASONS.foodUnsure };
}

export function applyPoseVerdict(d: Decision, verdict: 'MESMA_POSE' | 'POSE_DIFERENTE' | 'DUVIDA'): Decision {
  if (verdict === 'MESMA_POSE') return d;
  return { ...d, status: 'em_revisao', reason: verdict === 'POSE_DIFERENTE' ? REASONS.poseDifferent : REASONS.poseUnsure };
}

export type Command =
  | { type: 'ranking' }
  | { type: 'equipes' }
  | { type: 'regras' }
  | { type: 'alimento'; food: string }
  | { type: 'inscrever'; name: string }
  | { type: 'pendentes' }
  | { type: 'aprovar'; note: string }
  | { type: 'recusar'; note: string }
  | { type: 'equipe'; name: string }
  | { type: 'meulocal'; name: string }
  | { type: 'motivacao' }
  | { type: 'ajuda' }
  | { type: 'atividades' }
  | { type: 'ativar'; on: boolean; names: string[] }
  | { type: 'pausar'; on: boolean }
  | { type: 'reiniciar' }
  | { type: 'confirmar'; yes: boolean }
  | { type: 'monitorar'; on: boolean }
  | { type: 'ficargostoso' }
  | { type: 'parabens'; on: boolean }
  | { type: 'remover' }
  | { type: 'iniciar'; args: string }
  | { type: 'prorrogar'; days: number }
  | { type: 'facao'; keep: number }
  | { type: 'alimentos' }
  | { type: 'definiralimento'; verdict: 'saudavel' | 'nao_saudavel'; names: string[] };

/** Comandos de texto. '!' ainda é aceito nos comandos antigos. */
export function parseCommand(text: string): Command | null {
  const t = text.trim();
  // competição aberta
  if (/^#monitorar ?treinos?(?![\p{L}\p{N}])/iu.test(t)) return { type: 'monitorar', on: true };
  if (/^#(parar|desativar|encerrar) ?(de ?)?monitora(r|mento) ?(os ?)?(treinos?)?(?![\p{L}\p{N}])/iu.test(t)) return { type: 'monitorar', on: false };
  if (/^#ficar ?gostos[oa](?![\p{L}\p{N}])/iu.test(t)) return { type: 'ficargostoso' };
  const congrats = /^#(ativar|desativar) ?parab(e|é)ns(?![\p{L}\p{N}])/iu.exec(t);
  if (congrats) return { type: 'parabens', on: congrats[1]!.toLowerCase() === 'ativar' };
  if (/^[#!]motiva(c|ç)(a|ã)o(?![\p{L}\p{N}])/iu.test(t)) return { type: 'motivacao' };
  if (/^[#!](ajuda|comandos)\b/i.test(t)) return { type: 'ajuda' };
  if (/^[#!]ranking\b/i.test(t)) return { type: 'ranking' };
  if (/^[#!]equipes\b/i.test(t)) return { type: 'equipes' };
  if (/^[#!]regras\b/i.test(t)) return { type: 'regras' };
  if (/^[#!]pendentes\b/i.test(t)) return { type: 'pendentes' };
  if (/^[#!]atividades(?![\p{L}\p{N}])/iu.test(t)) return { type: 'atividades' };
  const toggle = /^[#!](ativar|desativar)(?![\p{L}\p{N}])/iu.exec(t);
  if (toggle) {
    const names = t.slice(toggle[0].length).split(/[\s,;]+/).map((n) => n.replace(/^#+/, '')).filter(Boolean);
    return { type: 'ativar', on: toggle[1]!.toLowerCase() === 'ativar', names };
  }
  const pause = /^[#!](pausar|despausar)(?![\p{L}\p{N}])/iu.exec(t);
  if (pause) return { type: 'pausar', on: pause[1]!.toLowerCase() === 'pausar' };
  if (/^[#!]reiniciar(?![\p{L}\p{N}])/iu.test(t)) return { type: 'reiniciar' };
  // lista de alimentos dos admins (antes do #não, por causa de "#não saudável")
  if (/^#(saud(a|á)veis|alimentos)(?![\p{L}\p{N}])/iu.test(t)) return { type: 'alimentos' };
  const food = /^#(n(?:a|ã)o ?)?saud(?:a|á)vel(?![\p{L}\p{N}])/iu.exec(t);
  if (food) return { type: 'definiralimento', verdict: food[1] ? 'nao_saudavel' : 'saudavel', names: foodNames(t.slice(food[0].length)) };
  const answer = /^[#!](sim|n(?:a|ã)o)(?![\p{L}\p{N}])/iu.exec(t);
  if (answer) return { type: 'confirmar', yes: answer[1]!.toLowerCase() === 'sim' };
  if (/^\?\s*[^\s?]/.test(t)) return { type: 'alimento', food: t.replace(/^\?+/, '').trim() };
  if (/^#inscrever\b/i.test(t)) return { type: 'inscrever', name: clean(t.replace(/^#inscrever/i, '').replace(/@\S+/g, ''), 60) };
  if (/^#remover(?![\p{L}\p{N}])/iu.test(t)) return { type: 'remover' };
  // aceita também o jeito que o Felipe escreveu (#inicarcompeticao) e com espaço
  const start = /^#inici?ar ?(a ?)?competi(c|ç)(a|ã)o(?![\p{L}\p{N}])/iu.exec(t);
  if (start) return { type: 'iniciar', args: t.slice(start[0].length).trim() };
  if (/^#prorrogar(?![\p{L}\p{N}])/iu.test(t)) return { type: 'prorrogar', days: firstInt(t) };
  if (/^#fac(a|ã)o(?![\p{L}\p{N}])/iu.test(t)) return { type: 'facao', keep: firstInt(t) };
  if (/^#aprovar\b/i.test(t)) return { type: 'aprovar', note: t.replace(/^#aprovar/i, '').trim() };
  if (/^#recusar\b/i.test(t)) return { type: 'recusar', note: t.replace(/^#recusar/i, '').trim() };
  if (/^#meulocal\b/i.test(t)) return { type: 'meulocal', name: clean(t.replace(/^#meulocal/i, ''), 60) };
  if (/^#equipe\b/i.test(t)) return { type: 'equipe', name: clean(t.replace(/^#equipe/i, '').replace(/@\S+/g, ''), 40) };
  return null;
}

/** Separa os alimentos por vírgula, ponto e vírgula ou linha ("#saudavel tapioca, cuscuz"). */
export function foodNames(text: string): string[] {
  return text
    .split(/[,;\n]+/)
    .map((n) => n.replace(/\s+/g, ' ').trim().slice(0, 60))
    .filter(Boolean);
}

/** Primeiro número inteiro do texto (NaN se não tiver). */
function firstInt(t: string): number {
  const m = /\d+/.exec(t);
  return m ? Number(m[0]) : NaN;
}

function clean(s: string, max: number): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, max);
}

export const POSE_TAG = '#posedodia';

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/**
 * Hashtag escrita com variação ('#treinos', '#treinei', '#treinando', '#Hidratação').
 * Só usa quando nenhuma hashtag bate exatamente e uma única categoria bate pela raiz.
 * Raiz = hashtag sem a última vogal, para hashtags com 5 letras ou mais (#pose só aceita #poses).
 */
export function findRuleLoose(text: string, rules: Rule[]): Rule | undefined {
  const tags = hashtags(text).map(fold);
  const matches = (r: Rule) => {
    const h = fold(r.hashtag);
    const stem = h.length >= 6 ? h.replace(/[aeiou]$/, '') : null;
    return tags.some((t) => t === h || t === `${h}s` || (stem !== null && t.startsWith(stem)));
  };
  const found = rules.filter(matches);
  return found.length === 1 ? found[0] : undefined;
}
