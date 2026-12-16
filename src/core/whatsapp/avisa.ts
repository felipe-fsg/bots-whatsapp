import type { CommunityGroups, CommunityInfo, GroupMember, WhatsAppProvider } from '../types.js';
import { digits } from '../phone.js';

/** Cliente da AvisaAPI para um número de WhatsApp. */
export class AvisaClient implements WhatsAppProvider {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
    /** Esperas entre as tentativas (ms). Nos testes, [0, 0]. */
    private readonly retryWaits: number[] = [2_000, 5_000],
  ) {}

  /**
   * Chama a AvisaAPI. Se a conexão cair ou a AvisaAPI responder 5xx, tenta
   * de novo mais 2 vezes (2 s e 5 s depois). Não repete quando estoura o tempo
   * limite (a mensagem pode ter saído e iria duplicada) nem quando o WhatsApp
   * pede para diminuir as consultas (429 / rate-overlimit).
   */
  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const waits = this.retryWaits;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
          method,
          headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        const name = (err as Error)?.name;
        if (name === 'TimeoutError' || name === 'AbortError' || attempt >= waits.length) throw err;
        await sleep(waits[attempt]!);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        // "rate-overlimit" é o WhatsApp pedindo para diminuir: repetir só piora (e pode travar o número).
        const rateLimited = res.status === 429 || /429|rate-overlimit/i.test(text);
        if (!rateLimited && res.status >= 500 && attempt < waits.length) {
          await sleep(waits[attempt]!);
          continue;
        }
        throw new Error(`AvisaAPI ${method} ${path} respondeu ${res.status}: ${text.slice(0, 300)}`);
      }
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
  }

  async sendText(chatJid: string, text: string): Promise<void> {
    await this.call('POST', '/actions/sendMessage', { number: chatJid, message: text });
  }

  async sendTextWithId(chatJid: string, text: string): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r: any = await this.call('POST', '/actions/sendMessage', { number: chatJid, message: text });
    return String(r?.data?.response?.data?.Id ?? r?.response?.data?.Id ?? r?.data?.Id ?? r?.id ?? r?.messageId ?? '');
  }

  /**
   * Manda texto marcando pessoas. Os números vão na lista de menções da mensagem (contextInfo.mentionedJid),
   * então todos recebem a notificação de "marcado" mesmo sem o @ aparecer no texto.
   */
  async sendTextMentions(chatJid: string, text: string, jids: string[]): Promise<void> {
    const list = [...new Set(jids.map((j) => (j.includes('@') ? j.replace(/:\d+(?=@)/, '') : `${digits(j)}@s.whatsapp.net`)))];
    await this.call('POST', '/actions/sendMessage', {
      number: chatJid,
      message: text,
      // A AvisaAPI não publica o nome do campo; mandamos nos formatos usados por APIs baseadas no whatsmeow.
      mentions: list,
      mentionedJid: list,
      ContextInfo: { MentionedJID: list },
    });
  }

  /** Tira alguém do grupo (POST /group/update, action remove). O número do bot precisa ser admin do grupo. */
  async removeParticipant(chatJid: string, jid: string): Promise<void> {
    const participant = jid.includes('@') ? jid.replace(/:\d+(?=@)/, '') : `${digits(jid)}@s.whatsapp.net`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r: any = await this.call('POST', '/group/update', { groupId: chatJid, participants: [participant], action: 'remove' });
    // A AvisaAPI às vezes responde 200 com o erro dentro (ex.: { data: { code: 500 } }).
    const code = Number(r?.data?.code ?? r?.code ?? 200);
    if (r?.status === false || r?.success === false || r?.data?.success === false || code >= 400) {
      throw new Error(`AvisaAPI não removeu: ${JSON.stringify(r).slice(0, 300)}`);
    }
    this.groupCache = undefined; // a lista de membros mudou
  }

  /**
   * Liga ou desliga o "só admins mandam mensagens" (announce do WhatsApp). O número do bot precisa ser admin.
   * A AvisaAPI não publica a rota disso; tentamos as usadas por APIs baseadas no whatsmeow e conferimos
   * na lista de grupos (campo IsAnnounce) se mudou mesmo. A rota confirmada fica guardada.
   * Devolve 'ok' (conferido) ou 'unverified' (a AvisaAPI aceitou, mas a lista não mostra o grupo).
   * `trace` recebe o que cada tentativa respondeu, para achar a rota certa nos logs.
   */
  async setAdminsOnly(chatJid: string, on: boolean, trace: string[] = []): Promise<'ok' | 'unverified'> {
    const attempts: { path: string; body: unknown }[] = [
      { path: '/group/announce', body: { groupId: chatJid, announce: on, GroupJID: chatJid, Announce: on } },
      { path: '/group/update', body: { groupId: chatJid, action: on ? 'announcement' : 'not_announcement' } },
      { path: '/group/settings', body: { groupId: chatJid, announce: on, setting: on ? 'announcement' : 'not_announcement' } },
    ];
    const all = attempts.map((_, i) => i);
    const route = this.announceRoute;
    const order = route === undefined ? all : [route, ...all.filter((i) => i !== route)];
    let accepted = false;
    for (const i of order) {
      const a = attempts[i]!;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const r: any = await this.call('POST', a.path, a.body);
        const code = Number(r?.data?.code ?? r?.code ?? 200);
        if (r?.status === false || r?.success === false || r?.data?.success === false || code >= 400) {
          throw new Error(JSON.stringify(r).slice(0, 300));
        }
        let now = await this.freshAdminsOnly(chatJid);
        if (typeof now === 'boolean' && now !== on) {
          // o WhatsApp pode demorar um pouco para mostrar a mudança na lista: confere de novo antes de desistir
          await sleep(this.retryWaits[0] ?? 0);
          now = await this.freshAdminsOnly(chatJid);
        }
        trace.push(`${a.path}: respondeu ${JSON.stringify(r).slice(0, 300)}; IsAnnounce depois = ${String(now)}`);
        if (now === on) {
          this.announceRoute = i;
          return 'ok';
        }
        if (typeof now !== 'boolean') accepted = true;
      } catch (err) {
        trace.push(`${a.path}: ${String(err).slice(0, 300)}`);
      }
    }
    if (accepted) return 'unverified';
    throw new Error(`AvisaAPI não mudou o grupo: ${trace.join(' | ')}`);
  }

  private announceRoute?: number;

  /** Consulta a lista de grupos de novo (não a guardada, nem uma consulta que já estava a caminho). */
  private async freshAdminsOnly(chatJid: string): Promise<boolean | undefined | string> {
    if (this.groupFetch) await this.groupFetch.catch(() => {});
    this.groupCache = undefined;
    return this.isAdminsOnly(chatJid).catch((err) => `erro na lista: ${String(err).slice(0, 150)}`);
  }

  /** true se só admins mandam mensagens; undefined se a AvisaAPI não informar. */
  private async isAdminsOnly(chatJid: string): Promise<boolean | undefined> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const group: any = (await this.groups()).find((g) => g.JID === chatJid);
    const v = group?.IsAnnounce ?? group?.GroupAnnounce?.IsAnnounce ?? group?.announce;
    return typeof v === 'boolean' ? v : undefined;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private groupCache?: { at: number; groups: any[] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private groupFetch?: Promise<any[]>;
  private groupCooldownUntil = 0;

  /**
   * Lista de grupos do número. Guardada por GROUPS_TTL_MS e compartilhada por todos os grupos da conexão:
   * cada consulta vira uma consulta ao WhatsApp, e consultas demais fazem o WhatsApp responder
   * "429 rate-overlimit" e travar o número (inclusive as respostas do bot). Depois de um 429, fica
   * GROUPS_COOLDOWN_MS sem consultar, usando a última lista que deu certo.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async groups(): Promise<any[]> {
    const now = this.now();
    if (this.groupCache && now - this.groupCache.at < AvisaClient.GROUPS_TTL_MS) return this.groupCache.groups;
    if (now < this.groupCooldownUntil) {
      if (this.groupCache) return this.groupCache.groups;
      throw new Error('AvisaAPI GET /group/list em pausa: o WhatsApp pediu para diminuir as consultas (429)');
    }
    this.groupFetch ??= (async () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const res: any = await this.call('GET', '/group/list');
        const groups = res?.data?.data?.Groups ?? res?.data?.Groups ?? res?.Groups ?? [];
        this.groupCache = { at: this.now(), groups };
        return groups;
      } catch (err) {
        if (/429|rate-overlimit/i.test(String(err))) this.groupCooldownUntil = this.now() + AvisaClient.GROUPS_COOLDOWN_MS;
        if (this.groupCache) return this.groupCache.groups;
        throw err;
      } finally {
        this.groupFetch = undefined;
      }
    })();
    return this.groupFetch;
  }

  static GROUPS_TTL_MS = 5 * 60_000;
  static GROUPS_COOLDOWN_MS = 15 * 60_000;
  private now(): number {
    return Date.now();
  }

  /**
   * Comunidade do grupo. A AvisaAPI (whatsmeow) devolve na lista de grupos: LinkedParentJID (a comunidade
   * de um subgrupo), IsParent (a própria comunidade) e IsDefaultSubGroup (o grupo de avisos dela).
   */
  async communityOf(chatJid: string, ownPhone?: string): Promise<CommunityInfo | null> {
    const groups = await this.groups();
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const parentOf = (g: any) => str(g?.LinkedParentJID) ?? str(g?.GroupLinkedParent?.LinkedParentJID) ?? str(g?.linkedParentJid) ?? str(g?.linkedParent);
    // Lista vazia = a AvisaAPI falhou (ela responde {code: 500, data: []}); não dá para dizer que não é comunidade.
    if (!groups.length) throw new Error('a AvisaAPI não devolveu a lista de grupos (erro do lado dela)');
    const group = groups.find((g) => g.JID === chatJid);
    if (!group) throw new Error('este grupo não aparece na lista de grupos da AvisaAPI');
    const parentJid = parentOf(group);
    if (!parentJid) return null;
    const isDefault = (g: any) => g?.IsDefaultSubGroup === true || g?.GroupIsDefaultSub?.IsDefaultSubGroup === true || g?.isDefaultSubGroup === true;
    const announce = groups.find((g) => g.JID !== chatJid && parentOf(g) === parentJid && isDefault(g));
    const parent = groups.find((g) => g.JID === parentJid);
    const name = str(parent?.Name) ?? str(parent?.GroupName?.Name) ?? str(announce?.Name);
    let botIsAdmin: boolean | undefined;
    if (announce && ownPhone) {
      const me = (announce.Participants ?? []).find((p: any) => digits(p.PhoneNumber ?? p.JID) === digits(ownPhone));
      botIsAdmin = me ? me.IsAdmin === true || me.IsSuperAdmin === true : undefined;
    }
    const groupName = str(group?.Name) ?? str(group?.GroupName?.Name);
    return { parentJid, ...(name ? { name } : {}), ...(groupName ? { groupName } : {}), announceJid: announce ? String(announce.JID) : null, ...(botIsAdmin === undefined ? {} : { botIsAdmin }) };
  }

  /** Grupos da mesma comunidade (LinkedParentJID igual), mais a própria comunidade se aparecer na lista. */
  async communityGroups(chatJid: string, fresh = false): Promise<CommunityGroups | null> {
    if (fresh) this.groupCache = undefined;
    const groups = await this.groups();
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const parentOf = (g: any) => str(g?.LinkedParentJID) ?? str(g?.GroupLinkedParent?.LinkedParentJID) ?? str(g?.linkedParentJid) ?? str(g?.linkedParent);
    const isDefault = (g: any) => g?.IsDefaultSubGroup === true || g?.GroupIsDefaultSub?.IsDefaultSubGroup === true || g?.isDefaultSubGroup === true;
    const nameOf = (g: any) => str(g?.Name) ?? str(g?.GroupName?.Name);
    const parentJid = parentOf(groups.find((g) => g.JID === chatJid));
    if (!parentJid) return null;
    const name = nameOf(groups.find((g) => g.JID === parentJid));
    const list = groups
      .filter((g) => g.JID === parentJid || parentOf(g) === parentJid)
      .map((g) => {
        const n = nameOf(g);
        return { jid: String(g.JID), ...(n ? { name: n } : {}), isParent: g.JID === parentJid, isAnnounce: isDefault(g), members: AvisaClient.members(g) };
      });
    return { parentJid, ...(name ? { name } : {}), groups: list };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private static members(group: any): GroupMember[] {
    return (group?.Participants ?? []).map((p: any) => ({
      jid: String(p.JID ?? ''),
      lid: p.LID ? String(p.LID) : undefined,
      phone: digits(p.PhoneNumber ?? p.JID),
      admin: p.IsAdmin === true || p.IsSuperAdmin === true,
      ...(String(p.DisplayName ?? p.PushName ?? p.Name ?? '').trim() ? { name: String(p.DisplayName ?? p.PushName ?? p.Name).trim() } : {}),
    }));
  }

  /** A AvisaAPI devolve todos os grupos do número; pode levar ~30 s. */
  async listGroupMembers(chatJid: string): Promise<GroupMember[]> {
    const groups = await this.groups();
    return AvisaClient.members(groups.find((g) => g.JID === chatJid));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
