import type postgres from 'postgres';
import type { Sql } from '../../db.js';
import { digits, last8 } from '../../core/phone.js';
import type { Challenge, Checkin, CheckinStatus, Participant, Rule } from './types.js';

/** Acesso ao banco do módulo Splinter. */
export class SplinterRepo {
  constructor(private readonly sql: Sql) {}

  /**
   * Desafio ativo do bot. A competição oficial e a aberta (monitoramento de treinos) podem rodar
   * juntas: aqui vem a oficial, se houver.
   */
  async activeChallenge(botId: string): Promise<Challenge | null> {
    const rows = await this.sql<Challenge[]>`
      select * from splinter_challenges where bot_id = ${botId} and status = 'ativo' order by open_mode limit 1`;
    return rows[0] ?? null;
  }

  /** Todos os desafios ativos (oficial primeiro, depois a aberta). */
  activeChallenges(botId: string): Promise<Challenge[]> {
    return this.sql<Challenge[]>`
      select * from splinter_challenges where bot_id = ${botId} and status = 'ativo' order by open_mode`;
  }

  /** Competição aberta (#monitorartreinos) ligada, se houver. */
  async activeOpenChallenge(botId: string): Promise<Challenge | null> {
    const rows = await this.sql<Challenge[]>`
      select * from splinter_challenges where bot_id = ${botId} and status = 'ativo' and open_mode limit 1`;
    return rows[0] ?? null;
  }

  /**
   * Desafio para os comandos: o ativo; senão o próximo em rascunho (para inscrever antes
   * de começar); senão o último encerrado (para ver o ranking final).
   */
  async currentChallenge(botId: string): Promise<Challenge | null> {
    const rows = await this.sql<Challenge[]>`
      select * from splinter_challenges where bot_id = ${botId}
      order by case status when 'ativo' then 0 when 'rascunho' then 1 else 2 end, open_mode, starts_on desc limit 1`;
    return rows[0] ?? null;
  }

  /** Desafio aberto (#monitorartreinos) mais recente do bot, em qualquer situação. */
  async lastOpenChallenge(botId: string): Promise<Challenge | null> {
    const rows = await this.sql<Challenge[]>`
      select * from splinter_challenges where bot_id = ${botId} and open_mode order by created_at desc limit 1`;
    return rows[0] ?? null;
  }

  /**
   * Liga a competição aberta: reativa a última que existiu (mantém inscritos e pontos) ou cria
   * uma nova com as categorias e regras do último desafio do bot (ou as padrão, se nunca houve).
   */
  async startOpenChallenge(botId: string, today: string, defaults: { rules: Omit<Rule, 'id'>[]; settings: Partial<Challenge> }): Promise<{ ch: Challenge; created: boolean }> {
    const old = await this.lastOpenChallenge(botId);
    if (old) {
      const [ch] = await this.sql<Challenge[]>`
        update splinter_challenges set status = 'ativo', ends_on = greatest(ends_on, ${today}::date) where id = ${old.id} returning *`;
      return { ch: ch!, created: false };
    }
    return this.sql.begin(async (tx) => {
      const [model] = await tx<Challenge[]>`
        select * from splinter_challenges where bot_id = ${botId} and not open_mode order by created_at desc limit 1`;
      const copy = model ? settingsOf(model) : {};
      const row = {
        ...defaults.settings,
        ...copy,
        bot_id: botId,
        name: 'Competição aberta de treinos',
        starts_on: today,
        ends_on: '2099-12-31',
        status: 'ativo',
        open_mode: true,
        daily_congrats: true,
        team_bonus_points: 0,
        daily_summary: false,
        persona_messages: false,
      };
      const [ch] = await tx<Challenge[]>`insert into splinter_challenges ${tx(row as Record<string, unknown>)} returning *`;
      await copyRulesAndLists(tx, model?.id ?? null, ch!.id, defaults.rules);
      return { ch: ch!, created: true };
    });
  }

  /** Competição marcada para começar (#iniciarcompeticao), ainda não começou. */
  async scheduledChallenge(botId: string): Promise<Challenge | null> {
    const rows = await this.sql<Challenge[]>`
      select * from splinter_challenges where bot_id = ${botId} and status = 'rascunho' order by starts_on limit 1`;
    return rows[0] ?? null;
  }

  /**
   * #iniciarcompeticao: marca uma competição nova (fica em 'rascunho' até o dia de começar).
   * Se já havia uma marcada, só troca as datas. A nova copia regras e configurações da última
   * competição com inscrição pelos admins (ou da última que houver; senão, as padrão).
   */
  async scheduleChallenge(
    botId: string,
    dates: { name: string; starts_on: string; ends_on: string },
    defaults: { rules: Omit<Rule, 'id'>[]; settings: Partial<Challenge> },
  ): Promise<{ ch: Challenge; rescheduled: boolean }> {
    const old = await this.scheduledChallenge(botId);
    if (old) {
      const [ch] = await this.sql<Challenge[]>`
        update splinter_challenges set name = ${dates.name}, starts_on = ${dates.starts_on}, ends_on = ${dates.ends_on}
        where id = ${old.id} returning *`;
      return { ch: ch!, rescheduled: true };
    }
    return this.sql.begin(async (tx) => {
      const [model] = await tx<Challenge[]>`
        select * from splinter_challenges where bot_id = ${botId} order by open_mode, created_at desc limit 1`;
      const row = {
        ...defaults.settings,
        ...(model ? settingsOf(model) : {}),
        ...(model && !model.open_mode
          ? {
              team_bonus_points: model.team_bonus_points,
              daily_summary: model.daily_summary,
              persona_messages: model.persona_messages,
              persona_interval_h: model.persona_interval_h,
            }
          : {}),
        bot_id: botId,
        ...dates,
        status: 'rascunho',
        open_mode: false,
      };
      const [ch] = await tx<Challenge[]>`insert into splinter_challenges ${tx(row as Record<string, unknown>)} returning *`;
      await copyRulesAndLists(tx, model?.id ?? null, ch!.id, defaults.rules);
      return { ch: ch!, rescheduled: false };
    });
  }

  /**
   * Começa a competição marcada se o dia chegou: encerra a que estava ativa e traz os inscritos
   * dela (e os eliminados no #facão; quem saiu com #remover fica de fora). Sem competição ativa,
   * traz os da última que houve. Se a anterior era a competição aberta, não traz ninguém: na
   * competição de verdade só entra quem um admin inscreve. Devolve nulo se não tinha nada para começar.
   */
  async activateScheduled(botId: string, today: string): Promise<{ ch: Challenge; previous: Challenge | null; carried: number } | null> {
    return this.sql.begin(async (tx) => {
      const [next] = await tx<Challenge[]>`
        select * from splinter_challenges where bot_id = ${botId} and status = 'rascunho' and starts_on <= ${today}::date
        order by starts_on limit 1 for update`;
      if (!next) return null;
      const [previous] = await tx<Challenge[]>`
        select * from splinter_challenges where bot_id = ${botId} and id <> ${next.id} and status <> 'rascunho' and not open_mode
        order by (status = 'ativo') desc, created_at desc limit 1`;
      // a competição aberta (monitoramento) continua rodando junto
      await tx`update splinter_challenges set status = 'encerrado' where bot_id = ${botId} and status = 'ativo' and not open_mode`;
      const [ch] = await tx<Challenge[]>`update splinter_challenges set status = 'ativo' where id = ${next.id} returning *`;
      let carried = 0;
      // da competição aberta ninguém passa: quem entrou com #ficargostoso não entra na competição de verdade
      if (previous && !previous.open_mode) {
        const rows = await tx`
          insert into splinter_participants (challenge_id, phone, name, ranking_name)
          select ${next.id}, phone, name, ranking_name from splinter_participants
          where challenge_id = ${previous.id} and (active or saida = 'facao')
          on conflict (challenge_id, phone) do nothing returning id`;
        carried = rows.length;
      }
      return { ch: ch!, previous: previous ?? null, carried };
    });
  }

  /** #prorrogar: empurra a data de fim. */
  async extendChallenge(challengeId: string, days: number): Promise<Challenge> {
    const [ch] = await this.sql<Challenge[]>`
      update splinter_challenges set ends_on = ends_on + ${days}::int where id = ${challengeId} returning *`;
    return ch!;
  }

  /** Ranking individual com o id de cada participante (para o #facão). */
  standings(challengeId: string) {
    return this.sql<{ id: string; name: string; points: number }[]>`
      select p.id, coalesce(nullif(p.ranking_name, ''), p.name) as name,
             coalesce(sum(c.points) filter (where c.status = 'valido'), 0)::float8 as points
      from splinter_participants p
      left join splinter_checkins c on c.participant_id = p.id
      where p.challenge_id = ${challengeId} and p.active
      group by p.id order by points desc, name`;
  }

  /** Tira da competição sem apagar nada (#remover / #facão). Volta com #inscrever. */
  async leave(participantIds: string[], why: 'removido' | 'facao'): Promise<void> {
    if (!participantIds.length) return;
    await this.sql`update splinter_participants set active = false, saida = ${why} where id = any(${participantIds}::uuid[])`;
  }

  async stopChallenge(challengeId: string): Promise<void> {
    await this.sql`update splinter_challenges set status = 'encerrado' where id = ${challengeId}`;
  }

  async setDailyCongrats(challengeId: string, on: boolean): Promise<void> {
    await this.sql`update splinter_challenges set daily_congrats = ${on} where id = ${challengeId}`;
  }

  /** Pontos válidos de cada participante num dia, do maior para o menor (só quem pontuou). */
  dayScores(challengeId: string, day: string) {
    return this.sql<{ phone: string; name: string; points: number; categories: string[] }[]>`
      select p.phone, coalesce(nullif(p.ranking_name, ''), p.name) as name, sum(c.points)::float8 as points,
             array_agg(c.category order by c.sent_at) as categories
      from splinter_checkins c join splinter_participants p on p.id = c.participant_id and p.active
      where c.challenge_id = ${challengeId} and c.status = 'valido' and c.day = ${day}
      group by p.id having sum(c.points) > 0 order by points desc, name`;
  }

  rules(challengeId: string): Promise<Rule[]> {
    return this.sql<Rule[]>`
      select id, category, hashtag, kind, points, max_per_day, max_per_week, active from splinter_rules
      where challenge_id = ${challengeId} order by id`;
  }

  async setRuleActive(ruleId: number, active: boolean): Promise<void> {
    await this.sql`update splinter_rules set active = ${active} where id = ${ruleId}`;
  }

  /** #ativar treino 5: limite de check-ins da categoria por semana (0 = sem limite). */
  async setRuleWeekLimit(ruleId: number, limit: number): Promise<void> {
    await this.sql`update splinter_rules set max_per_week = ${limit} where id = ${ruleId}`;
  }

  /** Liga ou desliga uma das funções do desafio que ficam na própria tabela do desafio. */
  async setChallengeFlag(challengeId: string, flag: 'daily_summary' | 'persona_messages' | 'require_location', on: boolean): Promise<void> {
    await this.sql`update splinter_challenges set ${this.sql({ [flag]: on })} where id = ${challengeId}`;
  }

  async setPaused(challengeId: string, paused: boolean, by: string): Promise<void> {
    await this.sql`update splinter_challenges set paused = ${paused}, paused_at = ${paused ? new Date() : null},
      paused_by = ${paused ? by : null} where id = ${challengeId}`;
  }

  /** Passo da confirmação do #reiniciar (0 = nenhum pedido em andamento). */
  async setResetStep(challengeId: string, step: number, by: string | null, at: Date | null): Promise<void> {
    await this.sql`update splinter_challenges set reset_step = ${step}, reset_by = ${by}, reset_asked_at = ${at}
      where id = ${challengeId}`;
  }

  /**
   * Zera a pontuação: guarda o ranking de antes e uma cópia de todos os check-ins no arquivo,
   * depois tira os check-ins do desafio. Participantes, equipes, locais e poses continuam.
   */
  async resetScores(challengeId: string, by: string): Promise<{ checkins: number }> {
    const ranking = await this.ranking(challengeId);
    return this.sql.begin(async (tx) => {
      const [reset] = await tx<{ id: number }[]>`
        insert into splinter_resets (challenge_id, done_by, checkins, ranking)
        values (${challengeId}, ${by}, 0, ${tx.json(ranking as never)}) returning id`;
      const moved = await tx`
        insert into splinter_checkins_arquivo (reset_id, checkin, photo_sha256)
        select ${reset!.id}, to_jsonb(c), c.photo_sha256 from splinter_checkins c where c.challenge_id = ${challengeId}
        returning id`;
      await tx`delete from splinter_checkins where challenge_id = ${challengeId}`;
      await tx`update splinter_resets set checkins = ${moved.length} where id = ${reset!.id}`;
      await tx`update splinter_challenges set reset_step = 0, reset_by = null, reset_asked_at = null where id = ${challengeId}`;
      return { checkins: moved.length };
    });
  }

  async participantByPhone(challengeId: string, phone: string): Promise<Participant | null> {
    if (digits(phone).length < 8) return null;
    const rows = await this.sql<Participant[]>`
      select id, phone, name, ranking_name, active, team_id from splinter_participants
      where challenge_id = ${challengeId} and right(phone, 8) = ${last8(phone)}
      order by active desc limit 1`;
    return rows[0] ?? null;
  }

  async countSameDay(challengeId: string, participantId: string, category: string, day: string): Promise<number> {
    const [r] = await this.sql<{ n: number }[]>`
      select count(*)::int as n from splinter_checkins
      where challenge_id = ${challengeId} and participant_id = ${participantId}
        and category = ${category} and day = ${day} and status <> 'recusado'`;
    return r?.n ?? 0;
  }

  /** Check-ins não recusados da categoria na semana (o Postgres começa a semana na segunda). */
  async countCategoryWeek(challengeId: string, participantId: string, category: string, day: string): Promise<number> {
    const [r] = await this.sql<{ n: number }[]>`
      select count(*)::int as n from splinter_checkins
      where challenge_id = ${challengeId} and participant_id = ${participantId} and category = ${category}
        and status <> 'recusado' and date_trunc('week', day) = date_trunc('week', ${day}::date)`;
    return r?.n ?? 0;
  }

  /** A mesma foto (hash do WhatsApp) já foi usada em qualquer desafio deste bot, mesmo antes de um #reiniciar? */
  async photoUsed(botId: string, sha256: string, msgId = ''): Promise<boolean> {
    if (!sha256) return false;
    // a mesma mensagem conta na oficial e na aberta: o check-in dela na outra competição não é "foto repetida"
    const rows = await this.sql`
      select 1 from splinter_checkins c join splinter_challenges ch on ch.id = c.challenge_id
      where ch.bot_id = ${botId} and c.photo_sha256 = ${sha256} and c.provider_msg_id <> ${msgId}
      union all
      select 1 from splinter_checkins_arquivo a join splinter_resets r on r.id = a.reset_id
      join splinter_challenges ch on ch.id = r.challenge_id
      where ch.bot_id = ${botId} and a.photo_sha256 = ${sha256} limit 1`;
    return rows.length > 0;
  }

  async insertCheckin(c: {
    challengeId: string;
    participantId: string;
    rule: Rule;
    msgId: string;
    sentAt: Date;
    day: string;
    status: CheckinStatus;
    reason: string;
    points: number;
    sha256: string;
    aiAnalysis: string | null;
  }): Promise<Checkin | null> {
    const rows = await this.sql<Checkin[]>`
      insert into splinter_checkins
        (challenge_id, participant_id, rule_id, category, kind, provider_msg_id, sent_at, day, status, reason, points, photo_sha256, ai_analysis)
      values
        (${c.challengeId}, ${c.participantId}, ${c.rule.id}, ${c.rule.category}, ${c.rule.kind}, ${c.msgId}, ${c.sentAt},
         ${c.day}, ${c.status}, ${c.reason}, ${c.points}, ${c.sha256 || null}, ${c.aiAnalysis})
      on conflict (challenge_id, provider_msg_id) do nothing
      returning *`;
    return rows[0] ?? null;
  }

  /** Último treino do participante esperando localização, mandado depois de `since`. */
  async pendingLocation(challengeId: string, participantId: string, since: Date): Promise<Checkin | null> {
    const rows = await this.sql<Checkin[]>`
      select * from splinter_checkins
      where challenge_id = ${challengeId} and participant_id = ${participantId}
        and status = 'aguardando_localizacao' and sent_at >= ${since}
      order by sent_at desc limit 1`;
    return rows[0] ?? null;
  }

  async setLocationResult(id: string, place: { name: string; distance: number } | null): Promise<void> {
    if (place) {
      await this.sql`update splinter_checkins set status = 'valido', reason = '', place_name = ${place.name},
        distance_m = ${place.distance} where id = ${id}`;
    } else {
      await this.sql`update splinter_checkins set status = 'em_revisao',
        reason = 'Nenhum local de treino perto da localização enviada' where id = ${id}`;
    }
  }

  /** Treinos sem localização depois do prazo vão para revisão. */
  async expireLocations(challengeId: string, before: Date): Promise<number> {
    const rows = await this.sql`
      update splinter_checkins set status = 'em_revisao', reason = 'Localização não enviada no prazo'
      where challenge_id = ${challengeId} and status = 'aguardando_localizacao' and sent_at < ${before}
      returning id`;
    return rows.length;
  }

  places(challengeId: string, participantId: string) {
    return this.sql<{ name: string; lat: number; lng: number }[]>`
      select name, lat, lng from splinter_places
      where challenge_id = ${challengeId} and (participant_id is null or participant_id = ${participantId})`;
  }

  async addPlace(challengeId: string, participantId: string | null, name: string, lat: number, lng: number): Promise<void> {
    await this.sql`insert into splinter_places (challenge_id, participant_id, name, lat, lng)
      values (${challengeId}, ${participantId}, ${name}, ${lat}, ${lng})`;
  }

  foods(challengeId: string) {
    return this.sql<{ name: string; verdict: 'saudavel' | 'nao_saudavel' }[]>`
      select name, verdict from splinter_foods where challenge_id = ${challengeId} order by name`;
  }

  /** Coloca o alimento na lista oficial dos admins (troca a classificação, se já estava). */
  async setFood(challengeId: string, name: string, verdict: 'saudavel' | 'nao_saudavel'): Promise<void> {
    await this.sql`insert into splinter_foods (challenge_id, name, verdict) values (${challengeId}, ${name}, ${verdict})
      on conflict (challenge_id, lower(name)) do update set verdict = excluded.verdict, name = excluded.name`;
  }

  async poseOfDay(challengeId: string, day: string) {
    const rows = await this.sql<{ title: string; image: Buffer | null; image_mime: string | null }[]>`
      select title, image, image_mime from splinter_poses where challenge_id = ${challengeId} and day = ${day}
      order by created_at desc limit 1`;
    return rows[0] ?? null;
  }

  async addPose(p: { challengeId: string; day: string; title: string; image?: Buffer; mime?: string; postedBy: string; msgId: string }) {
    await this.sql`insert into splinter_poses (challenge_id, day, title, image, image_mime, posted_by, provider_msg_id)
      values (${p.challengeId}, ${p.day}, ${p.title}, ${p.image ?? null}, ${p.mime ?? null}, ${p.postedBy}, ${p.msgId})`;
  }

  /** Inscreve ou corrige o nome (procura pelos 8 últimos dígitos do telefone). */
  async upsertParticipant(challengeId: string, phone: string, name: string): Promise<Participant> {
    const existing = await this.participantByPhone(challengeId, phone);
    if (existing) {
      const [p] = await this.sql<Participant[]>`
        update splinter_participants set name = ${name}, ranking_name = ${name}, active = true, saida = null
        where id = ${existing.id} returning id, phone, name, ranking_name, active, team_id`;
      return p!;
    }
    const [p] = await this.sql<Participant[]>`
      insert into splinter_participants (challenge_id, phone, name, ranking_name)
      values (${challengeId}, ${digits(phone)}, ${name}, ${name})
      returning id, phone, name, ranking_name, active, team_id`;
    return p!;
  }

  async countActiveParticipants(challengeId: string): Promise<number> {
    const [r] = await this.sql<{ n: number }[]>`
      select count(*)::int as n from splinter_participants where challenge_id = ${challengeId} and active`;
    return r?.n ?? 0;
  }

  /** Cria a equipe (ou acha pelo nome) e coloca os integrantes nela. Devolve de onde cada um saiu. */
  async setTeam(challengeId: string, name: string, participantIds: string[]) {
    return this.sql.begin(async (tx) => {
      const [team] = await tx<{ id: string; name: string }[]>`
        insert into splinter_teams (challenge_id, name) values (${challengeId}, ${name})
        on conflict (challenge_id, lower(name)) do update set name = excluded.name
        returning id, name`;
      const before = await tx<{ id: string; old: string | null }[]>`
        select p.id, t.name as old from splinter_participants p left join splinter_teams t on t.id = p.team_id
        where p.id = any(${participantIds}::uuid[])`;
      await tx`update splinter_participants set team_id = ${team!.id} where id = any(${participantIds}::uuid[])`;
      // equipes que ficaram vazias somem do ranking
      await tx`delete from splinter_teams t where t.challenge_id = ${challengeId}
        and not exists (select 1 from splinter_participants p where p.team_id = t.id)`;
      return { team: team!, before };
    });
  }

  ranking(challengeId: string) {
    return this.sql<{ name: string; points: number }[]>`
      select coalesce(nullif(p.ranking_name, ''), p.name) as name,
             coalesce(sum(c.points) filter (where c.status = 'valido'), 0)::float8 as points
      from splinter_participants p
      left join splinter_checkins c on c.participant_id = p.id
      where p.challenge_id = ${challengeId} and p.active
      group by p.id order by points desc, name`;
  }

  /** Soma dos integrantes + bônus nos dias em que todos da equipe treinaram (treino válido). */
  teamRanking(challengeId: string, bonus: number) {
    return this.sql<{ name: string; members: string; points: number; bonus_days: number }[]>`
      with members as (
        select t.id as team_id, t.name, p.id as participant_id, coalesce(nullif(p.ranking_name, ''), p.name) as pname
        from splinter_teams t join splinter_participants p on p.team_id = t.id and p.active
        where t.challenge_id = ${challengeId}
      ),
      size as (select team_id, count(*) as n from members group by team_id),
      pts as (
        select m.team_id, coalesce(sum(c.points), 0) as points
        from members m left join splinter_checkins c on c.participant_id = m.participant_id and c.status = 'valido'
        group by m.team_id
      ),
      days as (
        select m.team_id, c.day from members m
        join splinter_checkins c on c.participant_id = m.participant_id and c.status = 'valido' and c.kind = 'treino'
        group by m.team_id, c.day
        having count(distinct m.participant_id) = (select n from size s where s.team_id = m.team_id)
      ),
      bonus as (
        select d.team_id, count(*)::int as bonus_days from days d join size s using (team_id) where s.n >= 2 group by d.team_id
      )
      select max(m.name) as name, string_agg(m.pname, ' e ' order by m.pname) as members,
             (max(pts.points) + coalesce(max(b.bonus_days), 0) * ${bonus})::float8 as points,
             coalesce(max(b.bonus_days), 0)::int as bonus_days
      from members m join pts using (team_id) left join bonus b using (team_id)
      group by m.team_id order by points desc, name`;
  }

  /** Check-ins em revisão nos desafios dados (a mesma foto nas duas competições aparece uma vez). */
  inReview(challengeIds: string[]) {
    return this.sql<{ name: string; category: string; sent_at: Date; reason: string }[]>`
      select * from (
        select distinct on (c.provider_msg_id) coalesce(nullif(p.ranking_name, ''), p.name) as name, c.category, c.sent_at, c.reason
        from splinter_checkins c join splinter_participants p on p.id = c.participant_id
        where c.challenge_id = any(${challengeIds}::uuid[]) and c.status = 'em_revisao'
        order by c.provider_msg_id
      ) x order by sent_at`;
  }

  /** Check-ins de uma foto em todos os desafios dados (oficial e aberta). */
  checkinsByMessage(challengeIds: string[], msgId: string) {
    return this.sql<(Checkin & { name: string; rule_points: number | null })[]>`
      select c.*, coalesce(nullif(p.ranking_name, ''), p.name) as name, r.points as rule_points
      from splinter_checkins c join splinter_participants p on p.id = c.participant_id
      left join splinter_rules r on r.id = c.rule_id
      join splinter_challenges ch on ch.id = c.challenge_id
      where c.challenge_id = any(${challengeIds}::uuid[]) and c.provider_msg_id = ${msgId}
      order by ch.open_mode`;
  }

  async review(id: string, approve: boolean, points: number, reason: string, reviewer: string): Promise<void> {
    await this.sql`update splinter_checkins set status = ${approve ? 'valido' : 'recusado'}, points = ${approve ? points : 0},
      reason = ${reason}, reviewed_by = ${reviewer} where id = ${id}`;
  }

  /** Check-ins válidos com nome, para o Mestre Splinter comentar. */
  validCheckins(challengeId: string, fromDay: string, toDay: string) {
    return this.sql<{ name: string; category: string; points: number; day: string; sent_at: Date }[]>`
      select coalesce(nullif(p.ranking_name, ''), p.name) as name, c.category, c.points::float8 as points, c.day, c.sent_at
      from splinter_checkins c join splinter_participants p on p.id = c.participant_id
      where c.challenge_id = ${challengeId} and c.status = 'valido' and c.day between ${fromDay} and ${toDay}
      order by c.sent_at`;
  }
}

/** Configurações que passam de uma competição para a próxima. */
function settingsOf(model: Challenge): Partial<Challenge> {
  return {
    checkin_deadline: model.checkin_deadline,
    require_location: model.require_location,
    location_window_min: model.location_window_min,
    location_radius_m: model.location_radius_m,
    place_types: model.place_types,
    max_workouts_week: model.max_workouts_week,
    ai_photo_check: model.ai_photo_check,
    require_pose: model.require_pose,
    confirm_valid: model.confirm_valid,
    timezone: model.timezone,
  };
}

/** Copia categorias, lista de alimentos e locais de treino de todos (ou usa as categorias padrão). */
async function copyRulesAndLists(tx: postgres.TransactionSql, fromId: string | null, toId: string, defaults: Omit<Rule, 'id'>[]): Promise<void> {
  const rules = fromId
    ? await tx<Rule[]>`select category, hashtag, kind, points, max_per_day, max_per_week, active from splinter_rules where challenge_id = ${fromId} order by id`
    : defaults;
  for (const r of rules.length ? rules : defaults) {
    await tx`insert into splinter_rules (challenge_id, category, hashtag, kind, points, max_per_day, max_per_week, active)
      values (${toId}, ${r.category}, ${r.hashtag}, ${r.kind}, ${r.points}, ${r.max_per_day}, ${r.max_per_week ?? null}, ${r.active})`;
  }
  if (!fromId) return;
  await tx`insert into splinter_foods (challenge_id, name, verdict)
    select ${toId}, name, verdict from splinter_foods where challenge_id = ${fromId} on conflict do nothing`;
  await tx`insert into splinter_places (challenge_id, participant_id, name, lat, lng)
    select ${toId}, null, name, lat, lng from splinter_places where challenge_id = ${fromId} and participant_id is null`;
}
