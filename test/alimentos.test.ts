import { afterEach, describe, expect, it } from 'vitest';
import { world, type World } from './helpers.js';
import { parseCommand } from '../src/modules/splinter/rules.js';

const ANA = '5511911111111';
const ADMIN = '5511900000001';

let w: World;
afterEach(async () => {
  await w?.sql.end();
});

describe('comandos da lista de alimentos', () => {
  it('lê #saudavel, #naosaudavel e #saudaveis sem confundir com #não', () => {
    expect(parseCommand('#saudavel pão de queijo')).toEqual({ type: 'definiralimento', verdict: 'saudavel', names: ['pão de queijo'] });
    expect(parseCommand('#saudável tapioca, cuscuz')).toEqual({ type: 'definiralimento', verdict: 'saudavel', names: ['tapioca', 'cuscuz'] });
    expect(parseCommand('#naosaudavel coxinha')).toEqual({ type: 'definiralimento', verdict: 'nao_saudavel', names: ['coxinha'] });
    expect(parseCommand('#nao saudável coxinha')).toEqual({ type: 'definiralimento', verdict: 'nao_saudavel', names: ['coxinha'] });
    expect(parseCommand('#saudaveis')).toEqual({ type: 'alimentos' });
    expect(parseCommand('#nao')).toEqual({ type: 'confirmar', yes: false });
  });
});

describe('#saudavel no grupo', () => {
  it('só admin muda; o alimento entra na lista que vai para a IA e no #saudaveis', async () => {
    w = await world({ challenge: { require_location: false } });

    await w.send({ phone: ANA, at: '2026-11-09T10:00:00Z', text: '#saudavel coxinha' });
    expect(w.wa.last()).toContain('Só os admins');

    await w.send({ phone: ADMIN, at: '2026-11-09T10:01:00Z', text: '#saudavel Pão de queijo, tapioca' });
    expect(w.wa.last()).toContain('*Pão de queijo*, *tapioca* agora conta como alimentação saudável');

    // trocar a classificação não duplica
    await w.send({ phone: ADMIN, at: '2026-11-09T10:02:00Z', text: '#naosaudavel TAPIOCA' });
    const rows = await w.sql`select name, verdict from splinter_foods order by name`;
    expect(rows.map((r) => `${r.name}:${r.verdict}`)).toEqual(['Pão de queijo:saudavel', 'TAPIOCA:nao_saudavel']);

    await w.send({ phone: ANA, at: '2026-11-09T10:03:00Z', text: '#saudaveis' });
    expect(w.wa.last()).toContain('✅ Saudáveis: Pão de queijo');
    expect(w.wa.last()).toContain('❌ Não saudáveis: TAPIOCA');

    w.ai.prompts = [];
    await w.send({ id: 'F1', phone: ANA, at: '2026-11-09T10:04:00Z', image: { sha: 'f1', caption: '#comida' } });
    expect(w.ai.prompts.join('\n')).toContain('SAUDÁVEIS: Pão de queijo');
  });
});
