import type { BotModule } from '../../core/types.js';
import { adminOnly } from '../admins/index.js';

/**
 * #fechargrupo / #abrirgrupo: liga ou desliga o "só admins mandam mensagens" do WhatsApp.
 * Função do núcleo, para todos os bots. O número do bot precisa ser admin do grupo.
 */
export const grupo: BotModule = {
  id: 'grupo',
  async handle(ctx, msg) {
    if (msg.type !== 'text') return false;
    const m = /^[#!/](fechar|abrir)\s*grupo(?![\p{L}\p{N}])/iu.exec(msg.text.trim());
    if (!m) return false;
    const close = m[1]!.toLowerCase() === 'fechar';
    if (!(await ctx.isAdmin(msg.senderPhone))) {
      await ctx.reply(adminOnly(close ? 'fechar o grupo' : 'abrir o grupo'));
      return true;
    }
    const trace: string[] = [];
    let result: 'ok' | 'unverified' | void;
    try {
      if (!ctx.wa.setAdminsOnly) throw new Error('provedor não muda a configuração do grupo');
      result = await ctx.wa.setAdminsOnly(msg.chatJid, close, trace);
    } catch (err) {
      ctx.log.warn({ err: String(err), trace }, close ? 'fechargrupo: não consegui fechar o grupo' : 'abrirgrupo: não consegui abrir o grupo');
      const why = motivo(trace, String(err));
      await ctx.reply(
        `🛡️ Não consegui ${close ? 'fechar' : 'abrir'} o grupo sozinho (o número do bot precisa ser admin do grupo). Admins, mudem pelo WhatsApp em Dados do grupo > Configurações do grupo > Enviar mensagens, por favor.` +
          (why ? `\n\n🔧 Detalhe técnico: ${why}` : ''),
      );
      return true;
    }
    ctx.log.info({ result, trace }, close ? 'fechargrupo: resultado' : 'abrirgrupo: resultado');
    if (result === 'unverified') {
      await ctx.reply(
        `🛡️ Pedi para ${close ? 'fechar' : 'abrir'} o grupo, mas não consegui conferir se mudou. Se não mudou, admins, mudem pelo WhatsApp em Dados do grupo > Configurações do grupo > Enviar mensagens.`,
      );
      return true;
    }
    // Avisa depois de fechar (admin ainda pode mandar) e depois de abrir.
    await ctx.reply(
      close
        ? '🔒 Grupo fechado: agora só os admins mandam mensagens. Para liberar, um admin manda #abrirgrupo.'
        : '🔓 Grupo aberto: todo mundo pode mandar mensagens de novo.',
    );
    return true;
  },
};

/**
 * Resumo curto do que a AvisaAPI respondeu em cada tentativa, para o admin mandar ao suporte
 * sem precisar abrir os logs do servidor. Ex.: "announce: erro 404 | update: aceitou, mas o grupo continua aberto".
 */
export function motivo(trace: string[], err: string): string {
  const parts = trace.map((t) => {
    const path = /^\/group\/(\w+)/.exec(t)?.[1] ?? '?';
    const after = /IsAnnounce depois = (.*)$/.exec(t)?.[1];
    if (after === 'true' || after === 'false') {
      return `${path}: aceitou, mas o grupo continua ${after === 'true' ? 'fechado' : 'aberto'}`;
    }
    if (after) return `${path}: aceitou, ${after.slice(0, 80)}`;
    const status = /respondeu (\d{3})/.exec(t)?.[1];
    if (status) return `${path}: erro ${status}`;
    return `${path}: ${t.replace(/^[^:]*:\s*(Error:\s*)?/, '').slice(0, 80)}`;
  });
  if (!parts.length) return err.replace(/^Error:\s*/, '').slice(0, 120);
  return parts.join(' | ');
}
