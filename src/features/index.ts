import type { BotModule } from '../core/types.js';
import { agenda } from './agenda/index.js';
import { mascote } from './mascote/index.js';
import { resumo } from './resumo/index.js';
import { boasvindas } from './boasvindas/index.js';
import { pesquisa } from './pesquisa/index.js';
import { inativos } from './inativos/index.js';
import { curiar } from './curiar/index.js';
import { admins } from './admins/index.js';
import { superbanFeature } from './superban/index.js';
import { semgrupo } from './semgrupo/index.js';
import { instagram } from './instagram/index.js';
import { pista } from './pista/index.js';
import { suporte } from './suporte/index.js';
import { engajamento } from './engajamento/index.js';
import { grupo } from './grupo/index.js';
import { quem } from './quem/index.js';
import { tarot } from './tarot/index.js';
import { piadas } from './piadas/index.js';
import { aniversario } from './aniversario/index.js';
import { romance } from './romance/index.js';

/** Funções do núcleo. Um módulo pode limitar quais usa (o técnico, grupo profissional, só usa agenda, resumo e pesquisa). */
// engajamento vem primeiro para contar toda mensagem, inclusive comandos.
export const features: BotModule[] = [engajamento, suporte, grupo, inativos, boasvindas, agenda, resumo, pesquisa, curiar, admins, superbanFeature, semgrupo, instagram, pista, quem, tarot, piadas, romance, aniversario, mascote];
