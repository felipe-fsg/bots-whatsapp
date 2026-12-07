import { afterEach, describe, expect, it } from 'vitest';
import { AvisaClient } from '../src/core/whatsapp/avisa.js';
import { parseWhatsmeowEvent } from '../src/core/whatsapp/whatsmeow.js';
import { event, world, type World } from './helpers.js';

describe('AvisaClient tenta de novo', () => {
  it('repete quando a AvisaAPI responde 5xx ou a conexão cai, e desiste depois de 3 tentativas', async () => {
    let n = 0;
    const answers: (() => Response)[] = [
      () => new Response('erro', { status: 502 }),
      () => {
        throw new TypeError('fetch failed');
      },
      () => new Response('{"ok":true}'),
    ];
    const fake = (async () => answers[n++]!()) as unknown as typeof fetch;
    const c = new AvisaClient('https://api.exemplo/api', 'tok', fake, [0, 0]);
    await c.sendText('123@g.us', 'oi');
    expect(n).toBe(3);

    let m = 0;
    const sempre500 = (async () => {
      m++;
      return new Response('erro', { status: 500 });
    }) as unknown as typeof fetch;
    await expect(new AvisaClient('https://x', 'tok', sempre500, [0, 0]).sendText('1@g.us', 'oi')).rejects.toThrow('500');
    expect(m).toBe(3);
  });

  it('não repete erro 4xx nem tempo esgotado (a mensagem pode ter saído)', async () => {
    let n = 0;
    const fake = (async () => {
      n++;
      return new Response('não', { status: 400 });
    }) as unknown as typeof fetch;
    await expect(new AvisaClient('https://x', 'tok', fake, [0, 0]).sendText('1@g.us', 'oi')).rejects.toThrow('400');
    expect(n).toBe(1);

    let t = 0;
    const lento = (async () => {
      t++;
      throw new DOMException('tempo', 'TimeoutError');
    }) as unknown as typeof fetch;
    await expect(new AvisaClient('https://x', 'tok', lento, [0, 0]).sendText('1@g.us', 'oi')).rejects.toThrow();
    expect(t).toBe(1);
  });
});

describe('comando que quebra no meio', () => {
  let w: World;
  afterEach(async () => {
    await w?.sql.end();
  });

  it('avisa no grupo para mandar de novo em vez de ficar em silêncio', async () => {
    w = await world();
    const original = w.wa.sendText.bind(w.wa);
    let falhas = 1;
    w.wa.sendText = async (chat: string, text: string) => {
      if (falhas-- > 0) throw new Error('AvisaAPI fora do ar');
      return original(chat, text);
    };
    await w.send({ phone: '5511911111111', at: '2026-11-09T10:00:00Z', text: '#Ranking' });
    expect(w.wa.last()).toContain('Não consegui processar o *#ranking* agora');
  });
});

describe('chave do grupo chega antes da mensagem com o mesmo ID', () => {
  let w: World;
  afterEach(async () => {
    await w?.sql.end();
  });

  it('não descarta a mensagem de verdade como repetida', async () => {
    const ev = event({ phone: '5511911111111', at: '2026-11-09T10:00:00Z', text: '#ranking', id: 'SKDM1' });
    const soChave = structuredClone(ev);
    soChave.event.Message = { senderKeyDistributionMessage: { groupID: 'x' }, messageContextInfo: {} } as never;
    expect(parseWhatsmeowEvent(soChave)).toBeNull();

    w = await world();
    const conn = w.connectionId;
    // mesmo que uma casca vazia ocupe o ID antes, a mensagem com texto ainda é tratada
    const vazio = parseWhatsmeowEvent({ event: { ...soChave.event, Message: { algoNovo: {} } } })!;
    expect(vazio.type).toBe('other');
    await w.runtime.handle(conn, vazio);
    await w.runtime.handle(conn, parseWhatsmeowEvent(ev)!);
    await w.runtime.idle();
    expect(w.wa.last()).toContain('Ranking');
  });
});
