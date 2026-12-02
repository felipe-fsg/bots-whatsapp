import type { FastifyInstance } from 'fastify';
import type { Sql } from '../../db.js';
import type { InboundMessage } from '../types.js';
import { parseWhatsmeowEvent } from './whatsmeow.js';

/**
 * Piloto "modo sombra": registra cada mensagem de grupo recebida, por gateway, para comparar
 * a AvisaAPI com um gateway próprio (WuzAPI) ligado ao mesmo número. O gateway sombra nunca responde.
 */
export async function registrarSombra(sql: Sql, source: 'avisa' | 'wuzapi', msg: InboundMessage, hasMedia: boolean): Promise<void> {
  if (!msg.isGroup || msg.type === 'join' || msg.id.startsWith('edit:')) return;
  await sql`
    insert into gateway_sombra (source, msg_id, chat_jid, msg_type, has_media, sent_at)
    values (${source}, ${msg.id}, ${msg.chatJid}, ${msg.type}, ${hasMedia}, ${msg.timestamp})
    on conflict do nothing`;
}

/** Entrada do WuzAPI (WEBHOOK_FORMAT=json ou form). Só registra; não passa nada para os bots. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerSombraWebhook(app: FastifyInstance<any, any, any, any>, sql: Sql, secret: string, same: (a: string, b: string) => boolean): void {
  let ultimaLimpeza = 0;
  app.post<{ Querystring: { key?: string } }>('/webhook/sombra', async (req, reply) => {
    if (!same(req.query.key ?? '', secret)) return reply.code(401).send({ ok: false });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let body: any = req.body ?? {};
    try {
      if (typeof body.jsonData === 'string') body = { ...body, ...JSON.parse(body.jsonData) };
    } catch {
      return reply.code(400).send({ ok: false });
    }
    const type = String(body.type ?? '');
    if (type && type !== 'Message') return { ok: true, result: 'ignored' };
    const msg = parseWhatsmeowEvent(body.event ?? body);
    if (!msg) return { ok: true, result: 'ignored' };
    const hasMedia = Boolean(body.base64 || body.s3?.url);
    try {
      await registrarSombra(sql, 'wuzapi', msg, hasMedia);
      if (Date.now() - ultimaLimpeza > 3_600_000) {
        ultimaLimpeza = Date.now();
        await sql`delete from gateway_sombra where received_at < now() - interval '14 days'`;
      }
    } catch (err) {
      req.log.warn({ err }, 'sombra: falha ao registrar');
    }
    return { ok: true, result: 'recorded' };
  });
}
