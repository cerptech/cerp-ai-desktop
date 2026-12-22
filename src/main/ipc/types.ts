export interface ConversationHistoryEntry {
  role: 'user' | 'assistant'
  content: string
}

/** Elección de modelo del selector (Ola 1). 'auto' = el que devuelve /desktop/api-key. */
export type ModelChoice = 'auto' | 'fast' | 'powerful'

export interface SendPromptPayload {
  prompt: string
  sessionId?: string
  /**
   * Conversación a la que pertenece este prompt. El main mantiene una sesión del
   * SDK por conversationId, de modo que varias conversaciones corren en paralelo
   * sin pisarse. Si falta, cae en una sesión por defecto (comportamiento legacy).
   */
  conversationId?: string
  cwd?: string
  maxTurns?: number
  maxBudgetUsd?: number
  activeContextId?: string
  /**
   * Renderer-side conversation history. The main process inlines it into the
   * system prompt when starting a NEW SDK session, so model context survives
   * events that close the session (Plan Mode toggle, restored conversation,
   * cwd or context change). Ignored when the session is already open.
   */
  conversationHistory?: ConversationHistoryEntry[]
  /**
   * Selector de modelo (Ola 1). 'powerful' ("Potente") absorbe el antiguo Modo Turbo:
   * agentManager le aplica effort 'xhigh', habilita la tool Workflow y sube el techo
   * de presupuesto además de fijar el modelo Opus.
   */
  modelChoice?: ModelChoice
}

/** Adjunto validado (path real en disco + metadata) — dialog multiselección o drag&drop. */
export interface AttachmentFile {
  path: string
  name: string
  ext: string
  sizeBytes: number
}

/** Resultado de `dictation:transcribe`. `error` sigue la misma convención que el resto
 *  de las llamadas HTTP del main: 'auth' ya disparó AUTH_SESSION_EXPIRED, 'network' es
 *  cualquier otra falla, 'validation' es un problema con el audio en sí (vacío/grande). */
export interface DictationTranscribeResult {
  text?: string
  language?: string
  error?: 'auth' | 'network' | 'validation'
}

// IMPORTANT — tool lifecycle is keyed by `toolUseId`, NEVER by tool name.
// The Claude Agent SDK (0.3.x) delivers tool RESULTS as `type:'user'` messages whose
// content blocks are `{ type:'tool_result', tool_use_id, content, is_error }` — there is
// NO `type:'tool_result'` top-level message. Matching done→start by name is unreliable
// (duplicate names, missing name on results). Every tool_use block has a stable `id`;
// every tool_result carries the matching `tool_use_id`. We key on that everywhere.
export type AgentStreamEvent =
  | { type: 'text'; text: string }
  // Delta de streaming token a token (Ola 2) — solo para el mensaje del asistente
  // de NIVEL SUPERIOR (parent_tool_use_id null). Los deltas de subagentes se
  // enrutan aparte vía `subagent_text` y nunca llegan como `text_delta`.
  // `index` es el índice del content block dentro del mensaje (varios bloques de
  // texto son raros pero posibles); el renderer acumula por índice.
  | { type: 'text_delta'; text: string; index: number }
  | { type: 'tool_start'; toolUseId: string; name: string; input?: string }
  | { type: 'tool_done'; toolUseId: string; output?: string; isError?: boolean }
  | { type: 'thinking'; text: string }
  | { type: 'status'; message: string }
  // Explicit turn-start signal — sent when the first system task_started arrives
  // so the renderer badge flips to "activa" even before the first text/tool event.
  | { type: 'stream_start' }
  // Latido del main cada 5 s mientras hay un turno o una tarea de fondo en curso: el
  // agente sigue vivo (si el SDK deja de responder, el watchdog del main corta el turno
  // con un `error`). No toca el acumulador de texto, a diferencia de stream_start.
  // `idleMs`: cuánto hace que el SDK no manda ningún mensaje (0 mientras se espera al
  // usuario); el loader lo muestra para que nadie espere a ciegas al watchdog.
  | { type: 'heartbeat'; idleMs?: number }
  | { type: 'session_id'; sessionId: string }
  // toolUseId links the delegation to the specific Agent ToolExecution it created.
  // `task`: inicio del prompt (o la descripción); `description`: la descripción corta
  // del input de Agent, la que muestra el panel de agentes.
  | { type: 'agent_delegation'; toolUseId: string; agentName: string; task: string; description?: string }
  // Tareas de fondo del SDK (system task_started / task_progress / task_notification /
  // task_updated), reenviadas con su id para que el panel de agentes las siga una por
  // una. `toolUseId` = el tool_use que la lanzó (Agent, Bash en segundo plano, Workflow).
  // `taskType` es el discriminante crudo del SDK (p.ej. 'local_workflow').
  | { type: 'task_started'; taskId: string; toolUseId?: string; description: string; taskType?: string; subagentType?: string; workflowName?: string }
  | { type: 'task_progress'; taskId: string; toolUseId?: string; description?: string; lastToolName?: string; summary?: string; toolUses?: number }
  | { type: 'task_notification'; taskId: string; toolUseId?: string; status: 'completed' | 'failed' | 'stopped'; summary?: string; toolUses?: number; durationMs?: number }
  | { type: 'task_updated'; taskId: string; status?: string; description?: string }
  | { type: 'prompt_suggestions'; suggestions: string[] }
  | { type: 'ask_user_question'; questions: AskUserQuestionItem[] }
  // Subagent inner activity — tool calls made INSIDE a delegated subagent.
  // parentToolUseId = the Agent tool_use_id that spawned the subagent;
  // toolUseId = the subagent's own inner tool_use id (keys done→start).
  | { type: 'subagent_tool_start'; parentToolUseId: string; toolUseId: string; agentName: string; name: string; input?: string }
  | { type: 'subagent_tool_done'; parentToolUseId: string; toolUseId: string; output?: string; isError?: boolean }
  // Subagent text/reasoning forwarded in real-time (requires forwardSubagentText: true, SDK ≥ 0.2.119).
  | { type: 'subagent_text'; parentToolUseId: string; agentName: string; text: string }
  // Lienzo HTML del agente (tool `show_html`, MCP server `cerp`). Emitido por
  // htmlCanvasBridge en el momento en que se ejecuta la tool, NO por el mapeo
  // genérico tool_start/tool_done (que trunca input/output a 200/800 chars).
  | { type: 'html_canvas'; toolUseId: string; title: string; html: string }
  | { type: 'done'; cost?: number; turns?: number; duration?: number; tokensIn?: number; tokensOut?: number }
  // `code` distinguishes specific error causes the renderer needs to react to differently
  // (e.g. 'NO_CREDITS' → paywall banner instead of the generic error toast).
  // `retryPrompt`: el turno se cortó por un fallo (RQM-166) y "Reintentar" puede mandar
  // este prompt, que retoma la carga en curso donde quedó.
  | { type: 'error'; message: string; code?: string; retryPrompt?: string }

export interface AuthState {
  isAuthenticated: boolean
  user?: {
    name: string
    email: string
    picture?: string
    companyId: string
    companyName: string
  }
}

/**
 * Aviso de cambio de empresa por defecto (multi-empresa, plan DK-1.1): payload de
 * `AUTH_COMPANY_CHANGED`. Definido UNA vez acá; el guard de sesión y el preload lo
 * importan (el renderer lo toma del preload).
 */
export interface CompanyChangedNotice {
  /** Empresa nueva (de `/desktop/api-key`, o de `details.activeCompanyId` si el refetch falló). */
  companyId: string | null
  companyName: string | null
  message: string
}

/** Política de modelo de la empresa (ADR 016 del core) — ver `modelPolicy` en DesktopConfig. */
export type AiModelTier = 'economy' | 'standard' | 'powerful'

export interface AiModelPolicy {
  /** Tier que aplica ahora a "Auto". */
  tier: AiModelTier
  /** Techo del selector: con `maxTier !== 'powerful'`, "Potente" no está disponible. */
  maxTier: AiModelTier
  /** true si la empresa bajó de tier por su umbral de consumo del período. */
  degraded: boolean
}

export interface DesktopConfig {
  apiKey: string
  companyId: string
  userId: string
  maxBudgetPerQuery: number
  /** Modelo de "Auto" — ya resuelto por la política de la empresa en el core. */
  model: string
  /**
   * Modelos de "Rápido" y "Potente", recortados por el techo de la política
   * (con techo `standard`, `powerful` trae el modelo standard). Puede faltar
   * si el backend desplegado es anterior — el caller usa su fallback.
   */
  models?: { fast?: string; powerful?: string }
  /** Ausente en un backend anterior → sin política (todo disponible). */
  modelPolicy?: AiModelPolicy
  /**
   * Techo de coste por sesión según el plan de la empresa (Modelo CERP / créditos).
   * Puede faltar si el backend desplegado aún no incluye este campo — el caller
   * debe usar el fallback hardcodeado en ese caso.
   */
  maxBudgetUsd?: number
  /**
   * Mismo techo pero para el modo "Potente" (Opus + xhigh). El nombre del campo se
   * mantiene igual al que ya devuelve el backend (`maxBudgetUsdTurbo`, heredado del
   * antiguo Modo Turbo) para no requerir un cambio de contrato ahí.
   */
  maxBudgetUsdTurbo?: number
  /**
   * En qué español habla CERP IA (RQM-188): `es` = España (tú), `es-419` =
   * Latinoamérica (voseo). Lo resuelve el core; ausente en un backend anterior.
   */
  spanishVariant?: 'es' | 'es-419'
  /** Idioma de CERP IA (25-11): `en` si la persona eligió inglés en su perfil; manda sobre `spanishVariant`. */
  aiLanguage?: 'es' | 'es-419' | 'en'
  /** Reglas permanentes de la empresa (RQM-246), escritas en Ajustes del ERP. Ausente = sin reglas. */
  companyInstructions?: string
}

// ── ask_user_question tool types ──

export interface AskUserQuestionOption {
  label: string
  description: string
}

/**
 * Ficha de confirmación de una acción (apps conectadas): la arma el CÓDIGO con el
 * input real que se va a ejecutar, nunca el modelo. Opcional: sin ella el widget
 * muestra solo `question`, como siempre.
 */
export interface AskUserQuestionCard {
  title: string
  fields: Array<{ label: string; value: string }>
  preview?: string
  destructive?: boolean
}

export interface AskUserQuestionItem {
  question: string
  header: string
  multiSelect: boolean
  options: AskUserQuestionOption[]
  card?: AskUserQuestionCard
}

export interface AskUserQuestionPayload {
  questions: AskUserQuestionItem[]
}

// ── Apps conectadas (Composio) — pantalla «Apps» ──

/** `auth` = sesión vencida (401); `network` = el core no respondió o falló. */
export type IntegrationsErrorCode = 'auth' | 'network'

export interface IntegrationCatalogItem {
  toolkit: string
  displayName: string
  description: string
  /** Solo URLs https; sin logo la UI muestra la inicial. */
  logo: string | null
  /** Estado EN VIVO según Composio (no la tabla local). */
  connected: boolean
}

export interface IntegrationsCatalogResponse {
  items: IntegrationCatalogItem[]
  nextCursor: string | null
  error?: IntegrationsErrorCode
}

export interface ConnectedIntegration {
  toolkit: string
  displayName: string
  logo: string | null
}

export interface IntegrationsStatusResponse {
  items: ConnectedIntegration[]
  error?: IntegrationsErrorCode
}

export interface IntegrationActionResult {
  ok: boolean
  /** Solo en RECONCILE: `active` = Composio confirmó la conexión. */
  status?: 'active' | 'pending'
  error?: IntegrationsErrorCode | 'invalid'
}

/** Map of question text → chosen label(s) or "Otro: <free text>" */
export type UserAnswerPayload = Record<string, string | string[]>

export interface SubagentStep {
  /** The subagent's own inner tool_use id — keys done→start. */
  toolUseId?: string
  name: string
  input?: string
  output?: string
  /** 'interrupted' = el turno se cerró sin que llegara su resultado (ver stepLifecycle del renderer). */
  status: 'running' | 'done' | 'error' | 'interrupted'
  startTime: number
  endTime?: number
}

/** Lienzo HTML emitido por la tool `show_html` durante el turno. */
export interface HtmlCanvas {
  toolUseId: string
  title: string
  html: string
}

export interface ConversationMessage {
  role: 'user' | 'assistant'
  content: string
  agentContext?: string
  tools?: Array<{
    name: string
    input?: string
    output?: string
    status: string
    startTime: number
    endTime?: number
    agentName?: string
    /** Sub-steps from the subagent's own tool calls, keyed by parentToolUseId */
    subagentSteps?: SubagentStep[]
    /** Live text/reasoning streamed from the subagent (Fase 2, forwardSubagentText) */
    subagentText?: string
  }>
  /** Lienzos HTML emitidos por show_html durante este turno del asistente. */
  htmlCanvases?: HtmlCanvas[]
  timestamp: number
}

export interface ConversationSummary {
  _id: string
  title: string
  agentName: string
  updatedAt: string
  messageCount: number
}

export interface ConversationFull extends ConversationSummary {
  sessionId?: string
  activeContextId?: string
  messages: ConversationMessage[]
  metadata?: {
    cwd?: string | null
    totalCostUsd?: number
    totalTurns?: number
  }
}

// ── Auto-update (máquina de estados de src/main/updater.ts) ──

/** Por qué esta copia no se actualiza sola: código fuente (dev) o macOS sin firma. */
export type UpdateUnsupportedReason = 'dev' | 'macos'

/** En qué paso falló: buscar la versión, bajarla o lanzar el instalador. */
export type UpdateErrorPhase = 'check' | 'download' | 'install'

/**
 * Estado del updater. Lo decide SOLO el main (`updaterState.ts`) y se empuja al
 * renderer por `UPDATE_STATE`; el renderer no deduce nada de eventos sueltos.
 * `available` es el instante entre encontrar la versión y el primer progreso: con
 * `autoDownload` la descarga ya arrancó.
 */
export type UpdateState =
  | { status: 'unsupported'; reason: UpdateUnsupportedReason }
  | { status: 'idle' }
  | { status: 'checking' }
  /** `checkedAt`: epoch ms del último chequeo que no encontró nada. */
  | { status: 'not-available'; checkedAt: number }
  | { status: 'available'; version: string }
  | { status: 'downloading'; version: string; percent: number }
  | { status: 'downloaded'; version: string }
  /** `message`: texto para el usuario (el error crudo queda en el log del main). */
  | { status: 'error'; phase: UpdateErrorPhase; message: string }

export interface UpdaterSnapshot {
  state: UpdateState
  /** `app.getVersion()` de la copia instalada. */
  currentVersion: string
  /**
   * El core exigió una versión más nueva en esta ejecución (426
   * `DESKTOP_UPDATE_REQUIRED`). Dura hasta reiniciar: la versión instalada no cambia
   * sin reiniciar, y la próxima ya es la nueva.
   */
  required: boolean
  /** Crece con cada cambio: el renderer descarta una foto más vieja que la que ya tiene. */
  seq: number
}
