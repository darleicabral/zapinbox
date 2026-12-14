/**
 * C1 — Follow-up por inatividade (cadência de reengajamento), consumido pelo
 * cron `/api/v1/cron/inactivity-followup`.
 *
 * Regras (cadencia-reengajamento.md da Avant):
 *  - Só roda com o BOT ainda no comando (conversa 'open'/'ai_handling', não
 *    silenciada). Transferida pra equipe ("Só um momento") → não roda.
 *  - PARA quando um corretor já foi avisado (conversa com `assigned_to_user_id`):
 *    o aviso vai pro WhatsApp pessoal dele e ele continua o atendimento do
 *    próprio número, então cutucar o lead só atrapalha. Atribuído e esquecido é
 *    problema do SLA (lib/attendance/sla.ts), não do reengajamento.
 *  - PARA quando um humano respondeu depois da última mensagem do lead (corretor
 *    que digita direto, sem passar o bastão pelo bot).
 *  - Lead responde → a próxima entrada resetá `followup_step` (last_inbound_at
 *    passa a ser > last_followup_at) e a cadência recomeça.
 *  - Etapas por tenant (`followup_settings.steps`): cada uma dispara quando a
 *    inatividade (agora − last_inbound_at) cruza `after_minutes`. Etapa com
 *    `discard:true` encerra: move o lead pra "perdido" e resolve a conversa.
 *  - Respeita expediente, opt-out (contato bloqueado por STOP) e throttle.
 *  - Com o rodízio ligado, lead calado 15 min depois da IA vai pro corretor
 *    LIGAR em vez de levar toque (14/12/2026, lib/attendance/sem-resposta.ts).
 *
 * Service-role: filtra organization_id em toda query.
 */
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import {
  inBusinessHours,
  loadAttendanceSettings,
  minutosDesdeAberturaDaJanela,
  type BusinessHours,
} from "@/lib/attendance/rotation";
import { decidirSemResposta, encaminharSemResposta } from "@/lib/attendance/sem-resposta";

import { logger } from "@/lib/logger";

export interface FollowupStep {
  after_minutes: number;
  message: string;
  discard?: boolean;
}

interface FollowupSettings {
  organization_id: string;
  enabled: boolean;
  /** Instante da última ATIVAÇÃO. A cadência só pega conversa criada depois. */
  enabled_at: string | null;
  throttle_seconds: number;
  business_hours: BusinessHours | null;
  steps: FollowupStep[];
}

export interface FollowupSweepSummary {
  orgs_scanned: number;
  sent: number;
  discarded: number;
  reset: number;
  /** Cadencia encerrada porque o lead recusou (ver leadRecusou). */
  recusados: number;
  /** Lead calado 15+ min depois da IA, mandado pro corretor LIGAR (sem-resposta.ts). */
  encaminhados: number;
  errors: string[];
}

interface ConvRow {
  id: string;
  created_at: string;
  contact_id: string | null;
  status: string;
  last_inbound_at: string | null;
  /** Nossa ultima fala. Se for mais antiga que a dele, DEVEMOS uma resposta. */
  last_outbound_at: string | null;
  last_followup_at: string | null;
  followup_step: number;
  bot_silenced_until: string | null;
  /** Dono da conversa. Preenchido = corretor já foi avisado, cadência para. */
  assigned_to_user_id: string | null;
  contacts: {
    display_name: string | null;
    is_blocked: boolean;
    force_human: boolean;
    /** Telefone da equipe: a conversa existe pro histórico, mas não é lead. */
    is_internal: boolean | null;
  } | null;
}

/**
 * A mensagem saiu da CADENCIA, e nao e resposta de ninguem.
 *
 * 🐛 09/09/2026 — o furo da trava de 08/09. A cadencia envia pelo
 * sendMessageHandler, que atualiza `last_outbound_at`. Ou seja: o primeiro toque
 * mexe no proprio relogio que a trava consulta, e do segundo em diante ela
 * SEMPRE passa. A trava barrava um toque e liberava os proximos quatro.
 *
 * Medido nas conversas de 03 a 09/09: 19 leads escreveram, NUNCA receberam uma
 * resposta de verdade, e levaram 141 toques. O Waldeir levou 25. Cinco deles
 * receberam toque hoje as 9h em ponto, na abertura do expediente.
 *
 * Mensagem nova leva a marca em `metadata.followup_step`. Pro acervo que nao
 * tem marca, comparar com os textos das etapas resolve — sao frases fixas de
 * configuracao, com {nome} como unico buraco.
 */
export function ehMensagemDaCadencia(
  body: string | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
  steps: FollowupStep[],
): boolean {
  if (metadata && metadata.followup_step !== undefined && metadata.followup_step !== null) {
    return true;
  }
  const t = chaveDeTexto(body ?? "");
  if (!t) return false;
  return steps.some((s) => {
    const molde = chaveDeTexto(s.message);
    if (!molde) return false;
    // {nome} vira buraco: compara o que vem antes e depois do placeholder.
    const partes = molde.split(chaveDeTexto("{nome}"));
    if (partes.length === 2) {
      return t.startsWith(partes[0]!) && t.endsWith(partes[1]!);
    }
    return t === molde;
  });
}

function chaveDeTexto(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9{} ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * O lead RECUSOU. Cutucar depois disso e importunar.
 *
 * Pedido do Darlei (09/09/2026), olhando a conversa do Ronaldo Costa: as 09h07
 * ele respondeu "Bom dia, nao obrigado" a oferta de simulacao, o bot se
 * despediu bem ("Tranquilo, sem problema") — e as 09h13 a cadencia perguntou
 * "Oi, ainda ta por ai?".
 *
 * Duas camadas, porque o vocabulario da recusa e ambiguo:
 *
 *  1. RECUSA QUE SE EXPLICA SOZINHA, vale em qualquer contexto: "nao obrigado",
 *     "nao tenho interesse", "so tava olhando", "desisti", "ja comprei".
 *
 *  2. RECUSA QUE SO EXISTE COMO RESPOSTA A UMA OFERTA: "nao", "ok obrigado",
 *     "obrigado", "valeu". Um "nao" solto no meio da conversa costuma ser
 *     resposta a uma pergunta do bot ("ja tem financiamento?" / "conhece o
 *     bairro?") e nao recusa de nada. Mas TODA etapa da cadencia termina numa
 *     oferta, entao "nao" respondendo a um toque e recusa da oferta.
 *
 * O que NAO pode ser lido como recusa, tirado das falas reais desta semana:
 * "Vcs nao respondem", "vc nao fala nada", "nao me responde as mensagens" (sao
 * RECLAMACOES de abandono — o lead quer atencao, nao quer sair), "nao entendi
 * direito" (confusao), "Vc anuncia uma casa e nao sabe o endereco?" (pergunta),
 * "E nao queria sair da regua", "Se nao for no capela".
 */
const RECUSA_SOZINHA =
  /(n[ãa]o,? (muito )?obrigad|n[ãa]o obg|n[ãa]o,? valeu|n[ãa]o (tenho|ha|há) interesse|sem interesse|n[ãa]o me interessa|n[ãa]o (quero|queria) (mais|nada)|n[ãa]o vou querer|n[ãa]o pretendo|desisti|ja (comprei|resolvi|consegui|achei|fechei)|j[áa] (comprei|resolvi|consegui|achei|fechei)|s[óo] (tava|estava|estou|to|tô) (olhando|vendo|dando uma olhada)|n[ãa]o me atende|n[ãa]o preciso mais|pode (cancelar|encerrar)|me (tira|remove))/i;

// `nã` é o "não" truncado que o WhatsApp/autocorreção corta (a Karina, 24/09).
// Fica antes de n[ãa]o na alternância; "na" seco NÃO entra (é ambíguo).
const ENCERRAMENTO_APOS_OFERTA =
  /^(nã|n[ãa]o|nada|nops?|negativo|ok,?\s*obrigad\w*|obrigad\w*|valeu|vlw|tranquilo|de nada|blz|beleza|t[áa] (bom|certo)|agradeço|agradecido)[\s.!]*$/i;

/** Reclamacao de abandono: o oposto de recusa, ainda que cheia de "nao". */
const RECLAMACAO_DE_ABANDONO =
  /(n[ãa]o (me )?respond|n[ãa]o fala nada|ningu[eé]m respond|n[ãa]o me atender|sem resposta|cad[êe] (voc|vc))/i;

/**
 * ADIAMENTO DE HORIZONTE LONGO — o lead não recusa, ele empurra pra semanas ou
 * meses à frente. Pra a cadência dá no mesmo: cutucar em 5 minutos quem disse
 * "só no ano que vem" é importunar.
 *
 * 🐛 11/09/2026 — a Raphaela. Às 12h24 ela escreveu "resolvemos que vamos
 * deixar para olhar alguma coisa só no próximo ano", o bot se despediu bem, os
 * dois trocaram agradecimentos — e a cadência disparou as QUATRO etapas: 12h41,
 * 13h06, 14h27 e no dia seguinte às 12h28.
 *
 * ⚠️ Horizonte LONGO de propósito. "Agora não posso falar", "te chamo mais
 * tarde", "estou no trabalho" NÃO entram aqui: são adiamentos de horas, e a
 * etapa 2 da cadência existe exatamente pra eles ("Tem um horário melhor pra
 * gente falar?"). Tratar isso como recusa jogaria fora lead bom.
 */
const ADIAMENTO_LONGO =
  /((ano|m[êe]s) que vem|pr[óo]ximo ano|ano novo|mais pra? frente|depois do carnaval|(daqui|dentro) (a |de )?(uns?|alguns?|dois|tr[êe]s|quatro|cinco|seis|\d+)( \d+)? (meses|m[êe]s|semanas)|s[óo] (no |em |a partir de )?(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)|sem previs[ãa]o)/i;

/**
 * CORTESIA DE FECHAMENTO — "muito obrigada pela atenção", "pra você também".
 *
 * Isto não decide nada sozinho: serve pra ANDAR PRA TRÁS. A trava antiga olhava
 * só a última mensagem do lead, e na conversa da Raphaela a última era "Pra você
 * também !". A recusa de verdade estava duas falas antes, escondida atrás de
 * duas gentilezas. Educação não apaga o que o lead decidiu.
 */
const CORTESIA_DE_FECHAMENTO =
  /^(muito |mt )?(obrigad\w*|vlw|valeu|agradeç\w*|agradecid\w*)( (pela|pelo) (aten[çc][ãa]o|ajuda|retorno|informa[çc][ãa]o|resposta))?[\s.!😊👍🙏]*$|^(pra|para) (voc[êe]|vc|ti) tamb[ée]m[\s.!😊👍🙏]*$|^(igualmente|obg|de nada|imagina|tudo bem|tudo bom|ok|okay|blz|beleza|👍|🙏|😊)[\s.!😊👍🙏]*$/i;

export function ehCortesiaDeFechamento(texto: string | null | undefined): boolean {
  const t = (texto ?? "").trim();
  return t.length > 0 && CORTESIA_DE_FECHAMENTO.test(t);
}

export function leadRecusou(
  texto: string | null | undefined,
  opts: { respondendoACadencia: boolean },
): boolean {
  const t = (texto ?? "").trim();
  if (!t) return false;
  if (RECLAMACAO_DE_ABANDONO.test(t)) return false;
  if (RECUSA_SOZINHA.test(t)) return true;
  if (ADIAMENTO_LONGO.test(t)) return true;
  return opts.respondendoACadencia && ENCERRAMENTO_APOS_OFERTA.test(t);
}

/**
 * Qual fala do lead DECIDE se a cadência continua.
 *
 * Recebe as mensagens do lead da mais nova pra mais velha. Pula as gentilezas de
 * despedida e devolve a primeira fala com conteúdo. Se o lead voltou depois com
 * uma pergunta de verdade ("esse imóvel ainda tá disponível?"), é ELA que
 * decide, e uma recusa velha não trava mais nada — o lead reengajou sozinho.
 */
export function falaQueDecide(inbounds: Array<string | null>): string | null {
  for (const fala of inbounds) {
    const t = (fala ?? "").trim();
    if (!t) continue;
    if (ehCortesiaDeFechamento(t)) continue;
    return t;
  }
  return null;
}

/**
 * O lead está respondendo a um TOQUE DA CADÊNCIA (e não à resposta que o bot deu
 * depois)? É o que decide se um "não"/"nã" solto conta como recusa da oferta —
 * toda etapa da cadência termina numa pergunta/oferta.
 *
 * 🐛 28/09/2026 — a Karina respondeu "nã" ao toque "ainda tem interesse?" e o
 * bot mandou "Sem problemas" 9s depois. A trava antiga olhava a ÚLTIMA fala
 * nossa (o "Sem problemas", POSTERIOR ao "nã") e concluía que o "nã" não
 * respondia a oferta nenhuma — a cadência seguiu cutucando. O que importa é o
 * que saiu ANTES da fala do lead, não o que o bot respondeu depois.
 *
 * `historico` vem da mais nova pra mais velha (como no varredor).
 */
export function respondendoAoToque(
  historico: Array<{
    direction: string;
    body: string | null;
    metadata: Record<string, unknown> | null;
    sent_at: string;
  }>,
  ultimaDoLeadSentAt: string | null,
  steps: FollowupStep[],
): boolean {
  if (!ultimaDoLeadSentAt) return false;
  const corte = new Date(ultimaDoLeadSentAt).getTime();
  const nossaAntes = historico.find(
    (m) => m.direction === "outbound" && new Date(m.sent_at).getTime() < corte,
  );
  return Boolean(nossaAntes && ehMensagemDaCadencia(nossaAntes.body, nossaAntes.metadata, steps));
}

/**
 * Idade máxima da última mensagem do lead pra a cadência COMEÇAR.
 *
 * Existe por causa do incidente de 03/09/2026: ligar o reengajamento sobre o
 * acervo mandou 116 mensagens pra 34 conversas em 5 minutos, porque conversa
 * parada há horas já cruzou o prazo de todas as etapas. "Oi, ainda tá por aí?"
 * só faz sentido minutos depois do lead sumir, não dias. Em operação normal isto
 * nunca pega: a cadência começa poucos minutos depois do silêncio.
 */
const MAX_IDADE_PARA_INICIAR_MIN = 180;

/**
 * Silêncio mínimo pra cobrar DE NOVO quem já respondeu a um follow-up.
 *
 * 🐛 04/09/2026 — o Marcos recebeu 4 mensagens da cadência. Ele respondeu "Eu
 * estou no trabalho" às 09h09, e às 09h15 o sistema perguntou "Oi, ainda tá por
 * aí?" — passando por cima de uma pergunta que o bot tinha acabado de fazer.
 * Dos 9 leads que receberam follow-up naquela manhã, 2 responderam, e os DOIS
 * foram cobrados de novo.
 *
 * Causa: quando o lead responde, a cadência reinicia do zero, e a etapa 1 exige
 * só 5 minutos. Esses 5 minutos servem pra quem clicou no anúncio e desapareceu,
 * não pra quem está conversando e respondendo do trabalho. Quem respondeu não é
 * lead silencioso: a barra sobe pra uma hora.
 */
const MIN_SILENCIO_APOS_RESPOSTA_MIN = 60;

/**
 * O lead respondeu DEPOIS do nosso último follow-up? Pura, pra ser testável.
 *
 * Sem `last_followup_at` a cadência ainda não falou com ele, então não há o que
 * "responder" — e a etapa 1 segue valendo com o prazo normal.
 */
export function respondeuAoUltimoFollowup(
  lastInboundAt: string | null,
  lastFollowupAt: string | null,
): boolean {
  if (!lastFollowupAt || !lastInboundAt) return false;
  return new Date(lastInboundAt).getTime() > new Date(lastFollowupAt).getTime();
}

/**
 * A conversa entra na cadência, dado o instante da ATIVAÇÃO do reengajamento?
 *
 * Decisão do Darlei (03/09/2026): ao ativar, a cadência vale APENAS pra lead
 * novo, criado a partir daquele momento. Conversa que já existia fica fora pra
 * sempre, mesmo que o lead volte a escrever — o corte é a CRIAÇÃO da conversa,
 * não a última mensagem. Sem isso, ligar varre o acervo: em 03/09 foram 116
 * mensagens pra 34 conversas paradas, em cinco minutos.
 *
 * `enabledAt` nulo (tenant legado) devolve false de propósito: melhor exigir que
 * o gestor ative de novo, marcando o corte, do que mandar em massa.
 */
export function conversaElegivelPorAtivacao(
  conversaCriadaEm: string,
  enabledAt: string | null,
): boolean {
  if (!enabledAt) return false;
  return new Date(conversaCriadaEm).getTime() > new Date(enabledAt).getTime();
}

/**
 * A etapa `indice` pode disparar agora? Pura, pra ser testável sem banco.
 *
 * Duas regras nasceram do incidente de 03/09/2026 (116 mensagens em 34 conversas
 * em 5 minutos ao ligar a cadência sobre o acervo):
 *
 *  1. `after_minutes` sozinho não basta. Ele mede o silêncio DO LEAD, e lead
 *     parado há dias tem TODAS as etapas vencidas ao mesmo tempo — cada passada
 *     do cron mandava a próxima, e a cadência inteira saía em minutos. Daí o
 *     INTERVALO entre a etapa anterior e esta ter de ter passado desde o nosso
 *     último envio.
 *  2. Cadência não ressuscita conversa velha: só COMEÇA (etapa 0) se o lead
 *     falou há menos de `maxIdadeParaIniciarMin`. Cadência em andamento segue,
 *     senão a última etapa (24h) nunca aconteceria.
 *
 * A idade da etapa 0 é EFETIVA (04/09/2026): vale o menor entre o silêncio do
 * lead e o tempo desde a abertura do expediente. Sem isso quem escrevia de
 * madrugada nunca recebia nada — às 9h já estava fora da trava.
 */
/**
 * Qual etapa mandar, dado o silencio REAL do lead.
 *
 * 🐛 09/09/2026 — a cadencia andava etapa por etapa, entao lead que sumiu de
 * madrugada recebia, na abertura do expediente, a fila inteira das etapas
 * curtas: "Oi, ainda ta por ai?" as 09h00 e "Notei que voce nao pode responder
 * no momento" as 09h05, sobre uma conversa da 01h40. Aconteceu com tres leads
 * nessa manha.
 *
 * "Ainda ta por ai?" e frase pra quem sumiu ha cinco minutos. Pra quem sumiu ha
 * sete horas, a etapa certa e a que fala do imovel. Entao a escolha e pela MAIOR
 * etapa que o silencio real ja venceu, pulando as que ficaram atras — e o que
 * `after_minutes` sempre quis dizer ("mande isto quando o silencio passar de N").
 *
 * Em operacao normal isto nao muda nada: o cron roda a cada minuto, o silencio
 * cresce de um em um e nenhuma etapa e pulada. Pular so acontece quando a
 * cadencia NAO pode falar — fora do expediente, ou com a varredura parada — que
 * e exatamente quando andar a fila toda faz estrago.
 */
/**
 * Etapas em ordem crescente de prazo. Ordenar e barato e evita falha silenciosa.
 *
 * ⚠️ `escolherEtapa` pega a MAIOR etapa vencida e para no primeiro prazo nao
 * vencido, o que assume a lista crescente. Com uma lista fora de ordem — por
 * exemplo subir a etapa 0 de 5 pra 15 minutos e esquecer a etapa 1, que estava
 * em 10 — o silencio de 15 min venceria as duas e a escolha cairia na 1,
 * PULANDO a 0 pra sempre. Nada quebraria, nenhum erro apareceria: o lead
 * simplesmente receberia a mensagem errada. Ordenar aqui torna a configuracao a
 * prova disso, e na lista certa e no-op.
 */
export function etapasEmOrdem(steps: FollowupStep[]): FollowupStep[] {
  return [...steps].sort((a, b) => a.after_minutes - b.after_minutes);
}

export function escolherEtapa(
  steps: FollowupStep[],
  proximaEtapa: number,
  inactivityMin: number,
  jaEnviadas?: ReadonlySet<number>,
): number {
  if (proximaEtapa >= steps.length) return -1;
  let escolhida = -1;
  for (let i = proximaEtapa; i < steps.length; i++) {
    if (inactivityMin < steps[i]!.after_minutes) break;
    // Etapa cujo TEXTO ja saiu nesta conversa nao sai de novo. Ver a nota de
    // `etapasJaEnviadas`.
    if (jaEnviadas?.has(i)) continue;
    escolhida = i;
  }
  return escolhida;
}

/**
 * Indices das etapas cujo TEXTO ja foi enviado nesta conversa.
 *
 * 🐛 09/09/2026 — `followup_step` volta a zero cada vez que o lead responde
 * (isso e proposital: ele voltou, a cadencia recomeca). Mas quem responde curto
 * entra num laco: o Waldeir recebeu "Oi, ainda ta por ai?" SEIS VEZES em 40
 * minutos, dizendo "Sim" entre uma e outra. Subir a etapa de 5 pra 15 minutos
 * espacou o laco; nao o eliminou.
 *
 * A regra e do ponto de vista do lead: uma frase de robo repetida e o sinal mais
 * claro de que ninguem esta lendo. Cada etapa fala UMA vez por conversa.
 *
 * Casa por TEXTO, nao por indice, porque o indice se move quando a configuracao
 * muda — e a Avant mudou os prazos hoje. O texto e o que o lead viu.
 */
export function etapasJaEnviadas(
  steps: FollowupStep[],
  corposEnviados: (string | null)[],
): Set<number> {
  const vistos = new Set(corposEnviados.map((c) => chaveDeTexto(c ?? "")).filter(Boolean));
  const fora = new Set<number>();
  steps.forEach((s, i) => {
    const molde = chaveDeTexto(s.message);
    if (!molde) return;
    const partes = molde.split(chaveDeTexto("{nome}"));
    const casou =
      partes.length === 2
        ? [...vistos].some((v) => v.startsWith(partes[0]!) && v.endsWith(partes[1]!))
        : vistos.has(molde);
    if (casou) fora.add(i);
  });
  return fora;
}

export function podeDisparar(
  steps: FollowupStep[],
  indice: number,
  ctx: {
    inactivityMin: number;
    /** minutos desde o NOSSO último follow-up; null se nunca mandamos */
    desdeUltimoFollowupMin: number | null;
    maxIdadeParaIniciarMin?: number;
    /**
     * Minutos desde a ABERTURA do expediente; null fora dele ou sem janela.
     * Quem escreveu de madrugada não é lead velho, é lead que chegou fora do
     * horário: sem isto ele nunca entrava na cadência (às 9h já tinha 6h de
     * silêncio e a trava de idade barrava). Eram 4 numa noite só.
     */
    minutosDesdeAberturaMin?: number | null;
    /**
     * O lead respondeu ao nosso último follow-up? Aí ele NÃO está silencioso, e
     * a barra sobe pra `MIN_SILENCIO_APOS_RESPOSTA_MIN` — ver o comentário da
     * constante (o caso do Marcos, cobrado 6 min depois de dizer que estava no
     * trabalho).
     */
    respondeuAoUltimoFollowup?: boolean;
    /** E a estreia da cadencia nesta conversa? Decide a trava de idade. */
    primeiroToque?: boolean;
  },
): boolean {
  const step = steps[indice];
  if (!step) return false;

  // O prazo da etapa e medido no silencio REAL. Tentei medir em tempo de
  // expediente (09/09/2026) e as duas ideias se atropelam: com a espera
  // reancorada na abertura, a etapa de 1440 min nunca sairia, porque um dia de
  // expediente tem 540. Quem resolve o despejo de manha e escolherEtapa(),
  // pulando as etapas curtas ja vencidas — nao mexer no prazo.
  if (ctx.inactivityMin < step.after_minutes) return false;

  // Quem respondeu está conversando, não sumido: espera uma hora antes de
  // cobrar de novo, em vez dos 5 minutos da etapa 1.
  if (ctx.respondeuAoUltimoFollowup && ctx.inactivityMin < MIN_SILENCIO_APOS_RESPOSTA_MIN) {
    return false;
  }

  // Trava de idade: vale no PRIMEIRO toque da conversa, seja qual for a etapa
  // escolhida. Antes era keyed em `indice === 0`, e com escolherEtapa() pulando
  // pra frente uma conversa velha estrearia numa etapa adiante e escaparia da
  // trava — que existe justamente pra nao ressuscitar acervo (incidente de
  // 03/09: 116 mensagens em 5 minutos).
  const primeiroToque = ctx.primeiroToque ?? indice === 0;
  if (primeiroToque) {
    const maxIdade = ctx.maxIdadeParaIniciarMin ?? MAX_IDADE_PARA_INICIAR_MIN;
    const desdeAbertura = ctx.minutosDesdeAberturaMin;
    const idadeEfetiva =
      desdeAbertura == null ? ctx.inactivityMin : Math.min(ctx.inactivityMin, desdeAbertura);
    if (idadeEfetiva > maxIdade) return false;
  }

  if (indice === 0) return true;
  if (ctx.desdeUltimoFollowupMin == null) return true;
  const anterior = steps[indice - 1]!;
  const intervaloMin = Math.max(step.after_minutes - anterior.after_minutes, 0);
  return ctx.desdeUltimoFollowupMin >= intervaloMin;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function firstName(displayName: string | null): string {
  const n = (displayName ?? "").trim().split(/\s+/)[0] ?? "";
  return n.length >= 2 ? n : "tudo bem";
}

/** Move o lead do contato pra etapa "perdido" (descarte por inatividade). */
async function discardLead(
  admin: SupabaseClient,
  orgId: string,
  contactId: string,
): Promise<void> {
  const { data: lead } = await admin
    .from("crm_leads")
    .select("id, pipeline_id, status")
    .eq("organization_id", orgId)
    .eq("contact_id", contactId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!lead || (lead as { status: string }).status !== "open") return;

  const pipelineId = (lead as { pipeline_id: string }).pipeline_id;
  const { data: lostStage } = await admin
    .from("crm_stages")
    .select("id")
    .eq("organization_id", orgId)
    .eq("pipeline_id", pipelineId)
    .eq("is_lost", true)
    .eq("is_archived", false)
    .order("position", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!lostStage) return;

  await admin
    .from("crm_leads")
    .update({
      stage_id: (lostStage as { id: string }).id,
      status: "lost",
      lost_reason: "Inatividade (cadência de reengajamento)",
      closed_at: new Date().toISOString(),
    })
    .eq("id", (lead as { id: string }).id)
    .eq("organization_id", orgId);
}

async function sweepOrg(
  admin: SupabaseClient,
  settings: FollowupSettings,
  now: number,
  summary: FollowupSweepSummary,
): Promise<void> {
  const orgId = settings.organization_id;
  if (!Array.isArray(settings.steps) || settings.steps.length === 0) return;
  const steps = etapasEmOrdem(settings.steps);
  if (!inBusinessHours(settings.business_hours, new Date(now))) return; // fora do expediente
  // Quanto faz que o expediente abriu — entra na trava de idade da etapa 0.
  const desdeAberturaMin = minutosDesdeAberturaDaJanela(settings.business_hours, new Date(now));

  // ⚠️ SÓ LEAD NOVO (decisão do Darlei, 03/09/2026). A cadência vale apenas pra
  // conversa criada DEPOIS da ativação. Sem isto, ligar o reengajamento varre o
  // acervo: em 03/09 foram 116 mensagens pra 34 conversas paradas em 5 minutos,
  // porque conversa antiga já cruzou o prazo de todas as etapas.
  // Sem enabled_at (tenant legado) o worker NÃO varre nada de propósito: melhor
  // exigir que o gestor ative de novo, marcando o corte, que mandar em massa.
  if (!settings.enabled_at) {
    logger.warn("[followup] sem enabled_at, pulando org", { organization_id: orgId });
    return;
  }

  // Encaminhar ao corretor quem parou de responder a IA (14/12/2026). Só com o
  // rodízio ligado: é ele que escolhe o corretor. Desligado, vale a cadência.
  const atendimento = await loadAttendanceSettings(admin, orgId);
  const encaminharLigado = !!atendimento?.enabled;
  let encaminhadosNestaOrg = 0;

  const { data: rows } = await admin
    .from("conversations")
    .select(
      "id, created_at, contact_id, status, last_inbound_at, last_outbound_at, last_followup_at, followup_step, bot_silenced_until, assigned_to_user_id, contacts:contact_id(display_name, is_blocked, force_human, is_internal)",
    )
    .eq("organization_id", orgId)
    .in("status", ["open", "ai_handling"])
    .not("last_inbound_at", "is", null);

  for (const conv of (rows ?? []) as unknown as ConvRow[]) {
    // Conversa que já existia quando o reengajamento foi ativado nunca entra.
    if (!conversaElegivelPorAtivacao(conv.created_at, settings.enabled_at)) continue;

    // 🐛 07-08/09/2026 — O BOT MORREU (o provider passou a exigir um header) e a
    // cadencia seguiu rodando: 332 mensagens em 50 conversas cobrando lead que
    // NUNCA recebeu resposta. "Oi, ainda ta por ai?" pra quem escreveu e ficou
    // no vacuo e ofensivo, e nao e reengajamento: a gente deve a resposta.
    //
    // A bola tem de estar com o LEAD — e quem conta e a ULTIMA RESPOSTA DE
    // VERDADE, nunca `last_outbound_at`.
    //
    // 🐛 09/09/2026 — o furo da trava de ontem: a cadencia envia pelo
    // sendMessageHandler, que atualiza `last_outbound_at`. O primeiro toque
    // mexia no proprio relogio que a trava consultava, e do segundo em diante
    // ela sempre passava. Resultado medido: 19 leads escreveram, NUNCA
    // receberam resposta nenhuma, e levaram 141 toques (o Waldeir levou 25);
    // cinco deles as 9h de hoje, na abertura do expediente.
    //
    // Sem resposta nenhuma na conversa, a cadencia seria a UNICA coisa falando
    // com o lead. Isso nao e reengajamento, e um robo insistindo com quem ainda
    // espera a primeira palavra — e serve de rede pra qualquer falha futura do
    // agente, sem precisar saber a causa.
    const { data: ultimas } = await admin
      .from("messages")
      .select("direction, body, sent_via, sent_at, metadata")
      .eq("organization_id", orgId)
      .eq("conversation_id", conv.id)
      .order("sent_at", { ascending: false })
      .limit(15);
    type MsgLinha = {
      direction: string;
      body: string | null;
      sent_via: string | null;
      sent_at: string;
      metadata: Record<string, unknown> | null;
    };
    const historico = (ultimas ?? []) as MsgLinha[];
    const respostaDeVerdade = historico.find(
      (m) => m.direction === "outbound" && !ehMensagemDaCadencia(m.body, m.metadata, steps),
    );
    if (
      !respostaDeVerdade ||
      new Date(respostaDeVerdade.sent_at).getTime() < new Date(conv.last_inbound_at!).getTime()
    ) {
      continue;
    }

    // O lead RECUSOU → a cadencia para PRA SEMPRE nesta conversa.
    //
    // Pedido do Darlei (09/09/2026) olhando o Ronaldo Costa: as 09h07 ele
    // respondeu "Bom dia, nao obrigado" a oferta de simulacao, o bot se
    // despediu bem, e as 09h13 a cadencia perguntou "Oi, ainda ta por ai?".
    //
    // Zerar a etapa nao bastaria: a proxima passada recomecaria do zero. Manda
    // `followup_step` pro fim da fila, que e o mesmo estado de quem esgotou a
    // cadencia. O bot NAO e silenciado: se o lead voltar com uma pergunta, ele
    // responde — o que para e a insistencia por tempo, nao o atendimento.
    const ultimaDoLead = historico.find((m) => m.direction === "inbound");
    // 🐛 11/09/2026 — olhar SÓ a última fala do lead deixava passar a recusa que
    // o próprio lead cobriu com gentileza. Na conversa da Raphaela a última era
    // "Pra você também !"; o "vamos deixar para o próximo ano" estava duas falas
    // antes. Por isso a decisão anda pra trás pelas falas dele, pulando as
    // cortesias de despedida (ver falaQueDecide).
    const decisiva = falaQueDecide(
      historico.filter((m) => m.direction === "inbound").map((m) => m.body),
    );
    // Olha o toque que veio ANTES da fala do lead, não a resposta do bot depois
    // (senão o "Sem problemas" mascara a recusa — caso da Karina, 28/09).
    const respondendoACadencia = respondendoAoToque(
      historico,
      ultimaDoLead?.sent_at ?? null,
      steps,
    );
    if (
      (ultimaDoLead && leadRecusou(ultimaDoLead.body, { respondendoACadencia })) ||
      leadRecusou(decisiva, { respondendoACadencia: false })
    ) {
      // 🐛 12/09/2026 — ESTE RAMO ESTAVA REESCREVENDO E RE-EMITINDO A CADA TIQUE.
      //
      // Medido em 36h: 453 eventos `followup.recusado` para DUAS conversas, 448
      // deles numa só (a Raphaela, de 11/09). O cron passa de minutos em
      // minutos, a conversa continua casando com a regra de recusa, e o ramo
      // gravava de novo o mesmo `followup_step` e emitia de novo o mesmo evento.
      //
      // Não chegou a incomodar lead nenhum — nenhuma mensagem é enviada aqui —
      // mas é escrita e evento infinitos, crescendo com cada lead que recusa.
      //
      // A regra que faltava: só registrar quando o ESTADO MUDA. Quem já está no
      // fim da fila já está fora da cadência, e sair de novo não é notícia.
      const jaEstavaForaDaCadencia = conv.followup_step >= steps.length;
      if (jaEstavaForaDaCadencia) continue;

      await admin
        .from("conversations")
        .update({ followup_step: steps.length })
        .eq("id", conv.id)
        .eq("organization_id", orgId);
      await admin.rpc("emit_event" as never, {
        p_event_type: "followup.recusado",
        p_entity_kind: "conversation",
        p_entity_id: conv.id,
        p_payload: {
          conversation_id: conv.id,
          fala_do_lead: (ultimaDoLead?.body ?? "").slice(0, 200),
          // A fala que realmente decidiu, que pode nao ser a ultima.
          fala_decisiva: (decisiva ?? "").slice(0, 200),
        },
        p_metadata: { source: "inactivity-followup" },
        p_organization_id: orgId,
      } as never);
      summary.recusados += 1;
      continue;
    }
    if (!conv.contacts || conv.contacts.is_blocked || conv.contacts.force_human) continue;
    if (conv.contacts.is_internal) continue; // corretor não recebe cadência de lead
    // Transferida pra humano (silenciada) → cadência não roda.
    // ⚠️ O handoff grava bot_silenced_until='infinity' (EPIC-06/IA-06). O
    // PostgREST serializa timestamptz 'infinity' como a STRING "infinity", que
    // new Date() parseia como NaN — e `NaN > now` é false, então o check antigo
    // NÃO pegava o handoff e o follow-up cutucava conversa já entregue a humano.
    // Mesmo tratamento explícito que o dispatcher já faz (dispatcher/index.ts:226).
    const silencedUntil = conv.bot_silenced_until;
    if (
      silencedUntil &&
      (silencedUntil === "infinity" || new Date(silencedUntil).getTime() > now)
    ) {
      continue;
    }

    // Corretor já foi avisado → cadência PARA. Decisão do Darlei (03/09/2026):
    // o aviso sai no WhatsApp pessoal do corretor e ele continua o atendimento
    // do próprio número, então de nada serve o sistema seguir cutucando o lead.
    // A atribuição é exatamente o que dispara a notificação (lib/attendance/
    // assign.ts), por isso ela é o sinal. Lead atribuído e esquecido não fica
    // órfão: quem cobra é o SLA (lib/attendance/sla.ts), que reescala e, no teto
    // de passes, chama o gestor. Não é papel do reengajamento.
    if (conv.assigned_to_user_id) continue;

    const lastInbound = new Date(conv.last_inbound_at!).getTime();

    // Humano já respondeu depois da última mensagem do lead → NÃO cutucar.
    // Foi a causa do incidente 01/09: `bot_silenced_until` só é preenchido pela
    // tool de handoff do bot, então corretor que atende direto (pelo celular ou
    // pelo composer, sem o bot passar o bastão) não silenciava a cadência, e o
    // lead levava ping durante a negociação. Agora que o eco do WAHA é
    // descartado no ingest, `user`/`external_device` significam humano DE VERDADE,
    // então esta checagem é confiável. `sent_via='ai'` fica de fora de propósito
    // (é o próprio bot/follow-up, não conta como atendimento humano).
    const { data: humanReply } = await admin
      .from("messages")
      .select("id")
      .eq("organization_id", orgId)
      .eq("conversation_id", conv.id)
      .eq("direction", "outbound")
      .in("sent_via", ["user", "external_device"])
      .gt("sent_at", conv.last_inbound_at!)
      .limit(1)
      .maybeSingle();
    if (humanReply) continue;

    // Lead respondeu depois do nosso último follow-up → reseta a cadência.
    if (conv.followup_step > 0 && conv.last_followup_at) {
      if (lastInbound > new Date(conv.last_followup_at).getTime()) {
        await admin
          .from("conversations")
          .update({ followup_step: 0, last_followup_at: null })
          .eq("id", conv.id)
          .eq("organization_id", orgId);
        summary.reset += 1;
        continue;
      }
    }

    // ── Lead calado 15+ min depois da IA → corretor LIGA (14/12/2026) ──────
    // Vem ANTES da etapa de propósito: o 1º toque da Avant também vence aos 15
    // min, e o lead não pode levar "ainda tá por aí?" enquanto o corretor é
    // mandado ligar. Atribuída, a conversa sai da cadência na próxima passada
    // pela trava de `assigned_to_user_id`. Sem corretor elegível, segue o toque
    // normal como rede. Ver lib/attendance/sem-resposta.ts.
    {
      // `respostaDeVerdade` já é a última fala nossa que não é cadência, e veio
      // depois da última do lead (senão a conversa tinha saído lá em cima).
      const minDesdeRespostaDaIa = (now - new Date(respostaDeVerdade.sent_at).getTime()) / 60_000;
      const decisao = decidirSemResposta({
        encaminharLigado,
        minDesdeRespostaDaIa,
        minutosDesdeAberturaMin: desdeAberturaMin,
        encaminhadosNestaPassada: encaminhadosNestaOrg,
      });
      if (decisao === "esperar") continue;
      if (decisao === "encaminhar") {
        const corretor = await encaminharSemResposta(admin, {
          organizationId: orgId,
          conversationId: conv.id,
          now: new Date(now),
          minSemResposta: minDesdeRespostaDaIa,
        });
        if (corretor) {
          encaminhadosNestaOrg += 1;
          summary.encaminhados += 1;
          continue;
        }
        // Sem corretor elegível: o toque normal sai como rede.
      }
    }

    if (conv.followup_step >= steps.length) continue;
    const inactivityMin = (now - lastInbound) / 60_000;

    // Cada etapa fala UMA vez por conversa. `followup_step` zera quando o lead
    // responde, e quem responde curto entrava num laco: o Waldeir recebeu a
    // mesma frase 6x em 40 min. Ver etapasJaEnviadas().
    const { data: jaSaiu } = await admin
      .from("messages")
      .select("body")
      .eq("organization_id", orgId)
      .eq("conversation_id", conv.id)
      .eq("direction", "outbound")
      .order("sent_at", { ascending: false })
      .limit(60);
    const jaEnviadas = etapasJaEnviadas(
      steps,
      ((jaSaiu ?? []) as { body: string | null }[]).map((m) => m.body),
    );

    // A etapa vem do silencio REAL, pulando as que ficaram atras: quem sumiu ha
    // sete horas nao recebe "ainda ta por ai?". Ver escolherEtapa().
    const indice = escolherEtapa(steps, conv.followup_step, inactivityMin, jaEnviadas);
    if (indice < 0) continue; // nenhuma etapa vencida ainda
    const step = steps[indice]!;

    // Trava de idade (não ressuscitar conversa velha) + espaçamento entre etapas.
    // As duas nasceram do incidente de 03/09/2026 — ver podeDisparar().
    const desdeUltimoFollowupMin = conv.last_followup_at
      ? (now - new Date(conv.last_followup_at).getTime()) / 60_000
      : null;
    if (
      !podeDisparar(steps, indice, {
        inactivityMin,
        desdeUltimoFollowupMin,
        minutosDesdeAberturaMin: desdeAberturaMin,
        respondeuAoUltimoFollowup: respondeuAoUltimoFollowup(
          conv.last_inbound_at,
          conv.last_followup_at,
        ),
        primeiroToque: conv.followup_step === 0,
      })
    )
      continue;

    // ⚠️ RESERVA A ETAPA ANTES DE ENVIAR (mesmo incidente: a Norma recebeu a
    // MESMA frase 3x em 35s). Antes o código enviava e só depois avançava, então
    // duas passadas concorrentes do cron liam o mesmo followup_step e as duas
    // enviavam. O update condicional em followup_step é a reserva: quem não
    // atualizar nenhuma linha perdeu a corrida e não envia.
    const { data: reservou } = await admin
      .from("conversations")
      .update({
        followup_step: indice + 1,
        last_followup_at: new Date(now).toISOString(),
        ...(step.discard ? { status: "resolved", status_changed_at: new Date(now).toISOString() } : {}),
      })
      .eq("id", conv.id)
      .eq("organization_id", orgId)
      .eq("followup_step", conv.followup_step)
      .select("id");
    if (!reservou || reservou.length === 0) continue; // outra passada já pegou

    // Envia a mensagem da etapa (persiste + WAHA via sendMessageHandler).
    const body = step.message.replace(/\{nome\}/g, firstName(conv.contacts.display_name));
    try {
      await sendMessageHandler(
        admin,
        {
          organization_id: orgId,
          actor: { type: "ai_agent", id: "followup-worker", role: "agent" },
          requestId: randomUUID(),
        },
        {
          conversation_id: conv.id,
          type: "text",
          body,
          // MARCA: e o que permite a passada seguinte saber que esta fala foi da
          // cadencia e nao resposta de ninguem (ver ehMensagemDaCadencia).
          metadata: { followup_step: indice + 1 },
        },
      );
    } catch (err) {
      summary.errors.push(`${conv.id}: send ${err instanceof Error ? err.message : String(err)}`);
      // Devolve a etapa: com a reserva feita antes do envio, falhar aqui sem
      // desfazer pularia a etapa pra sempre. Preferimos tentar de novo na
      // próxima passada a perder o toque — e mandar 2x é pior que mandar tarde,
      // por isso a reserva vem antes mesmo assim.
      await admin
        .from("conversations")
        .update({ followup_step: conv.followup_step, last_followup_at: conv.last_followup_at })
        .eq("id", conv.id)
        .eq("organization_id", orgId);
      continue;
    }

    await admin.rpc("emit_event" as never, {
      p_event_type: "followup.sent",
      p_entity_kind: "conversation",
      p_entity_id: conv.id,
      p_payload: { conversation_id: conv.id, step: indice + 1, discard: !!step.discard },
      p_metadata: { source: "inactivity-followup" },
      p_organization_id: orgId,
    } as never);

    if (step.discard && conv.contact_id) {
      await discardLead(admin, orgId, conv.contact_id);
      summary.discarded += 1;
    }
    summary.sent += 1;

    if (settings.throttle_seconds > 0) await sleep(settings.throttle_seconds * 1000);
  }
}

export async function sweepFollowups(
  admin: SupabaseClient,
  opts: { now?: Date } = {},
): Promise<FollowupSweepSummary> {
  const summary: FollowupSweepSummary = {
    orgs_scanned: 0,
    sent: 0,
    discarded: 0,
    reset: 0,
    recusados: 0,
    encaminhados: 0,
    errors: [],
  };
  const now = (opts.now ?? new Date()).getTime();

  const { data: enabledOrgs, error } = await admin
    .from("followup_settings")
    .select("organization_id, enabled, throttle_seconds, business_hours, steps, enabled_at")
    .eq("enabled", true);
  if (error) {
    summary.errors.push(`load_settings: ${error.message}`);
    return summary;
  }

  for (const s of (enabledOrgs ?? []) as unknown as FollowupSettings[]) {
    if (!s.enabled) continue;
    summary.orgs_scanned += 1;
    try {
      await sweepOrg(admin, s, now, summary);
    } catch (err) {
      summary.errors.push(`${s.organization_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return summary;
}
