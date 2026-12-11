/**
 * Inbound server manager: owns every inbound A2A server instance. Each
 * instance binds one concrete agent preset (its session pool is composed from
 * that preset) and serves its own endpoint and AgentCard route. Instances are
 * persisted in the `inbound_servers` domain table and assembled on boot; the
 * manager owns route registration and the full lifecycle
 * (add/enable/disable/update/remove) driven from the GUI and facade, and
 * disposes every instance's environment on teardown.
 *
 * Skill declaration is DERIVED, never typed: "the preset decides its skills;
 * everything is a plugin." An instance's AgentCard skills are the
 * model-invocable entries of its preset's skill directory — the preset's
 * standing scope key (`agentPresets.standingKeyFor`) plus
 * `ctx.skills.list({ scope })` — resolved automatically at add/update/boot
 * and cached on the live instance; the creator types no skill text. A missing
 * skills service or standing mount falls back to a built-in `chat` skill so
 * minimal compositions stay exercisable.
 * @module dsh-a2a/servers/inbound-manager
 */

import type { Context } from '@deepseek-ai/cordis'
import { buildCard } from '../server/card.ts'
import { A2AServer } from '../server/a2a-server.ts'
import { A2aRoutes } from '../server/routes.ts'
import { ContextSessionPool, probeService, type AgentPresetsLike, type AgentRegistryLike, type AttachmentsLike, type CredentialsLike, type SkillsLike } from '../server/exec/agent-runtime.ts'
import { createSessionExecutor } from '../server/exec/session.ts'
import { createSubagentExecutor, type SubagentsLike } from '../server/exec/subagent.ts'
import { ExecutorSet } from '../server/executor.ts'
import { LiveInboundRegistry } from '../server/inbound-registry.ts'
import { ContextSessionRegistry } from '../server/session-registry.ts'
import { ScopedTaskStore, type TaskStore, type InboundServerRecord } from '../server/store.ts'
import type { A2aMetrics } from '../server/metrics.ts'
import type { AgentSkill } from '../protocol.ts'
import type { GateInput, GateResult } from '../server/a2a-server.ts'
import type { InboundTaskDecision } from '../events.ts'

/** Web-server slice the manager registers instance routes on. */
export interface WebServerLike {
  register(route: {
    readonly kind: 'exact' | 'prefix'
    readonly path: string
    handler(...args: unknown[]): unknown
  }): () => void
}

/** Host service slices one manager needs. */
export interface InboundManagerHost {
  readonly ctx: Context
  readonly webServer: WebServerLike
  readonly tasks: TaskStore
  readonly logger: { info(message: string): void; warn(message: string): void; error(message: string): void }
  readonly agents?: AgentRegistryLike
  readonly agentPresets?: AgentPresetsLike
  readonly skills?: SkillsLike
  readonly credentials?: CredentialsLike
  readonly subagents?: SubagentsLike
  readonly attachments?: AttachmentsLike
  readonly metrics?: A2aMetrics
  readonly sessionCwd: string
  readonly defaultBaseUrl: string
  readonly subagentProvider: string
  /** Deployment hard gate/default for the optional trace extension. */
  readonly inboundTrace: boolean
  /** Per-task inbound execution budget (0 = disabled). */
  readonly taskTimeoutMs?: number
  /** Sliding-window request limit per inbound source (0 = disabled). */
  readonly requestsPerMinute?: number
  /** Maximum concurrent tasks per inbound instance (0 = disabled). */
  readonly maxConcurrentTasks?: number
  /** HTTP body cap for inbound A2A routes. */
  readonly maxBodyBytes?: number
  /** Deployment default preset id (from `agentPresets.defaultId`), when known. */
  readonly defaultPresetId?: string
  /** Resolve the deployment's default model options (may be undefined). */
  readonly resolveDefaultModel?: () => { readonly provider?: string; readonly model?: string } | undefined
  /** Allocate a fresh stable instance id. */
  readonly newId: () => string
}

/** One live inbound instance's runtime handle. */
export interface LiveInboundServer {
  readonly id: string
  readonly name: string
  readonly record: InboundServerRecord
  /** Effective preset id (record's or the deployment default). */
  readonly preset: string | undefined
  /** Derived skill declarations (cached at assemble time). */
  readonly skills: readonly AgentSkill[]
  readonly card: ReturnType<typeof buildCard>
  readonly server: A2AServer
  readonly routes: A2aRoutes
  readonly inbound: LiveInboundRegistry
  readonly executors: ExecutorSet
  /** Live per-context session observation (SSE streaming per task). */
  readonly sessions: ContextSessionRegistry
  /** Preset-bound per-context session pool; absent = no agent loop mounted. */
  readonly sessionPool?: ContextSessionPool
  readonly endpointPath: string
  readonly cardPath: string
  /** Whether this instance has a bearer token; routes stay unpublished until true. */
  readonly hasAuth: boolean
  /** Effective trace policy after the deployment gate. */
  readonly traceEnabled: boolean
  dispose(): void
}

/** Creator input for a new (or updated) inbound instance. */
export interface InboundCreateInput {
  readonly name: string
  readonly description: string
  readonly version: string
  readonly endpointPath?: string
  /** Preset id; absent = the deployment default preset. */
  readonly preset?: string
  readonly authTokenEnv?: string
  /** Allow the optional trace extension on this instance (default from config). */
  readonly trace?: boolean
  readonly enabled?: boolean
}

export interface OpResult {
  readonly ok: boolean
  readonly message: string
}

function refuseExecutor(reason: string) {
  return {
    name: 'refuse',
    async execute(): Promise<{ parts: { text: string }[] }> {
      throw new Error(`a2a: ${reason}; refusing inbound task`)
    },
  }
}

/** Built-in fallback skill when no skills service / standing mount exists. */
export function chatFallbackSkills(): readonly AgentSkill[] {
  return [{ id: 'chat', name: 'chat', description: 'Conversational assistance over a DSH agent session.', tags: ['chat'] }]
}

/**
 * Derive an instance's AgentCard skills from its preset's skill directory.
 *
 * `agentPresets.standingKeyFor(preset)` yields the preset's standing scope
 * key (no agent required); `ctx.skills.list({ scope })` returns the catalogue
 * that preset agent actually sees (its layer + the deployment global). Only
 * model-invocable entries are advertised, mapped to `AgentSkill` (id = name,
 * name = name). Any missing service, failed mount, or empty catalogue falls
 * back to the built-in `chat` skill.
 *
 * @param agentPresets - the preset roster, or undefined.
 * @param skills - the skill registry, or undefined.
 * @param preset - the instance's preset id; undefined = deployment default.
 */
export async function derivePresetSkills(
  agentPresets: AgentPresetsLike | undefined,
  skills: SkillsLike | undefined,
  preset: string | undefined,
): Promise<readonly AgentSkill[]> {
  if (agentPresets?.standingKeyFor === undefined || skills === undefined) return chatFallbackSkills()
  try {
    const scope = await agentPresets.standingKeyFor(preset)
    const rows = await skills.list({ scope })
    const advertised: AgentSkill[] = rows
      .filter((row) => row.invocation?.modelInvocable !== false)
      .map((row) => ({
        id: row.name,
        name: row.name,
        ...(row.description !== undefined && row.description.length > 0 ? { description: row.description } : {}),
      }))
    return advertised.length > 0 ? advertised : chatFallbackSkills()
  } catch {
    return chatFallbackSkills()
  }
}

/** The managed env-var name backing one inbound instance's auth token. */
export function inboundAuthEnv(id: string): string {
  return `A2A_INBOUND_${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
}

/**
 * Resolve one inbound instance's bearer token: the credentials service first
 * (per-call layered read; the GUI writes here), then the process environment
 * (external `export` of the same name keeps working).
 */
export async function resolveAuthToken(
  credentials: CredentialsLike | undefined,
  envName: string | undefined,
): Promise<string | undefined> {
  if (envName === undefined) return undefined
  try {
    const stored = await credentials?.resolve(envName)
    if (stored !== undefined && stored.value.length > 0) return stored.value
  } catch {
    // fall through to the process environment
  }
  const direct = process.env[envName]
  return direct !== undefined && direct.length > 0 ? direct : undefined
}

/** Credentials first, then the record's local fallback token. */
async function inboundToken(host: InboundManagerHost, record: InboundServerRecord): Promise<string | undefined> {
  const stored = await resolveAuthToken(host.credentials, record.authTokenEnv)
  return stored ?? record.authToken
}

/** A short, UTF-8-safe title for an inbound A2A session (first prompt, not the model). */
export function inboundSessionTitle(serverName: string, firstPrompt: string): string {
  const cleaned = String(firstPrompt ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const words = cleaned.split(' ').filter(Boolean).slice(0, 8).join(' ')
  const snippet = [...(words || 'A2A 任务')].slice(0, 48).join('').trim() || 'A2A 任务'
  const prefix = String(serverName ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const full = prefix ? `${prefix} · ${snippet}` : snippet
  const truncate = (text: string, maxBytes: number): string => {
    let out = ''
    for (const char of text) {
      if (Buffer.byteLength(out + char, 'utf8') > maxBytes) break
      out += char
    }
    return out
  }
  // DSH's session-title default maxTitleBytes is 80; stay under it so the
  // ellipsis is not cut off by the host's own UTF-8 truncation.
  const limit = 80
  if (Buffer.byteLength(full, 'utf8') <= limit) return full
  return (truncate(full, limit - 3).trimEnd() + '…') || 'A2A 任务'
}

/**
 * Give a freshly opened inbound session a durable title. Session-title's
 * automatic fallback only accepts `source.kind === 'user'`; A2A messages use
 * their own producer source kind, so without this explicit rename every
 * inbound task shows up as an unnamed session in the DSH list.
 */
export function nameInboundSession(
  host: Pick<InboundManagerHost, 'ctx' | 'logger'>,
  record: Pick<InboundServerRecord, 'id' | 'name'>,
  info: { readonly sessionId: string; readonly firstPrompt: string; readonly session?: unknown },
): void {
  const service = probeService(host.ctx, 'sessionTitle', 'rename') as
    | {
      rename(session: unknown, title: string): unknown
      get?(session: unknown): { readonly source?: { readonly kind?: string } } | undefined
    }
    | undefined
  if (service === undefined) return
  let session = info.session
  if (session === undefined) {
    const sessions = probeService(host.ctx, 'sessions', 'get') as
      | { get(id: string): unknown }
      | undefined
    session = sessions?.get(info.sessionId)
  }
  if (session === undefined) return
  try {
    // Never overwrite a title the user already set.
    if (service.get?.(session)?.source?.kind === 'user') return
    service.rename(session, inboundSessionTitle(record.name, info.firstPrompt))
  } catch (error) {
    host.logger.warn(`[a2a:${record.id}] session title rename failed: ${String(error)}`)
  }
}

/** Assemble one live instance (skills and auth token already resolved). */
function assemble(record: InboundServerRecord, skills: readonly AgentSkill[], authToken: string | undefined, host: InboundManagerHost): LiveInboundServer {
  const endpointPath = record.endpointPath
  const cardPath = `${endpointPath.replace(/\/$/, '')}/agent-card.json`
  const preset = record.preset ?? host.defaultPresetId
  const traceEnabled = host.inboundTrace && (record.trace ?? host.inboundTrace)
  const tasks = new ScopedTaskStore(host.tasks, record.id)
  const card = buildCard({
    baseUrl: host.defaultBaseUrl,
    endpointPath,
    name: record.name,
    description: record.description,
    version: record.version,
    skills,
    trace: traceEnabled,
    ...(authToken !== undefined ? { authToken } : {}),
    ...(host.attachments !== undefined
      ? { inputModes: ['text/plain', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/octet-stream'] }
      : {}),
  })

  // One preset-bound session pool per instance. The instance id is part of the
  // derived session id so two instances cannot share a DSH session just
  // because a client reused the same contextId.
  const sessions = new ContextSessionRegistry()
  const sessionPool = host.agents
    ? new ContextSessionPool(host.agents, {
      cwd: host.sessionCwd,
      sessionNamespace: record.id,
      ...(host.agentPresets !== undefined ? { agentPresets: host.agentPresets } : {}),
      ...(preset !== undefined ? { presetId: () => preset } : {}),
      ...(host.attachments !== undefined ? { attachments: host.attachments } : {}),
      // `?.()` yields `{ provider?, model? } | undefined`, matching the
      // AgentRuntimeOptions.resolveAgentOptions signature under
      // exactOptionalPropertyTypes.
      resolveAgentOptions: () => host.resolveDefaultModel?.(),
      // First open of a context's session: persist the contextId → sessionId
      // binding so the durable store agrees with the pool. The scoped store
      // namespaces the binding by inbound instance. The write is memory-first
      // (write-chain visible); a durability failure must not fail the task
      // that just opened the session — log and continue.
      onSessionOpened: (info) => {
        nameInboundSession(host, record, info)
        return tasks.setContextSession(info.contextId, info.sessionId)
          .catch((err: unknown) => {
            host.logger.error(`[a2a:${record.id}] context binding persist failed: ${String(err)}`)
          })
      },
    })
    : undefined
  const sessionExecutor = sessionPool ? createSessionExecutor(sessionPool) : refuseExecutor('no agent loop mounted')
  const subagentExecutor = sessionPool !== undefined && host.subagents !== undefined
    ? createSubagentExecutor({ pool: sessionPool, subagents: host.subagents, provider: host.subagentProvider })
    : undefined
  const executors = new ExecutorSet({ chat: 'session' }, sessionExecutor, subagentExecutor)

  const inbound = new LiveInboundRegistry()
  const skillIds = new Set(skills.map((s) => s.id))
  const gate = async (input: GateInput): Promise<GateResult> => {
    if (!skillIds.has(input.skill)) {
      return { ok: false, reason: `unknown skill "${input.skill}"` }
    }
    const decision: InboundTaskDecision = {
      contextId: input.contextId,
      skill: input.skill,
      parts: input.parts,
      remotePeerId: input.remotePeerId,
    }
    const decided = await host.ctx.waterfall('a2a/inbound-task', decision, async () => decision)
    host.logger.info(`[a2a:${record.id}] inbound skill=${decided.skill} rejected=${decided.rejected?.reason ?? 'no'}`)
    if (decided.rejected !== undefined) return { ok: false, reason: decided.rejected.reason }
    return { ok: true }
  }

  const server = new A2AServer({
    card,
    store: tasks,
    executors,
    ...(authToken !== undefined ? { authToken } : {}),
    requireAuth: true,
    cardPath,
    gate,
    traceEnabled,
    // Stamp this instance onto its task records (session views attribute
    // contexts to the inbound instance they arrived through).
    serverId: record.id,
    ...(host.metrics !== undefined ? { metrics: host.metrics } : {}),
    ...(host.taskTimeoutMs !== undefined ? { taskTimeoutMs: host.taskTimeoutMs } : {}),
    ...(host.requestsPerMinute !== undefined ? { requestsPerMinute: host.requestsPerMinute } : {}),
    ...(host.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: host.maxConcurrentTasks } : {}),
    onInbound: (facts) => inbound.note({
      method: facts.method,
      ...(facts.source !== undefined ? { source: facts.source } : {}),
      taskIds: facts.taskIds,
      streaming: facts.streaming,
    }),
    onTaskSettled: (taskId) => {
      host.logger.info(`[a2a:${record.id}] task settled ${taskId}`)
      inbound.settle(taskId)
    },
    // Feed the per-instance session registry so the session view's
    // "streaming" column reflects live SSE subscriptions per task.
    onStreamOpen: ({ taskId }) => sessions.noteStreamOpen(taskId),
    onStreamClose: (taskId) => sessions.noteStreamClose(taskId),
  })
  const routes = new A2aRoutes(host.webServer, server, cardPath, host.maxBodyBytes ?? 1_048_576)

  return {
    id: record.id,
    name: record.name,
    record,
    preset,
    skills,
    card,
    server,
    routes,
    inbound,
    sessions,
    ...(sessionPool !== undefined ? { sessionPool } : {}),
    executors,
    endpointPath,
    cardPath,
    hasAuth: authToken !== undefined,
    traceEnabled,
    dispose: () => {
      routes.dispose()
      sessions.clear()
      void executors.disposeAll().catch(() => {})
    },
  }
}

/** Persisted-instance store over the inbound_servers table. */
export class DomainInboundStore {
  private static KEY(id: string): string {
    return `in:${id}`
  }

  constructor(private readonly table: {
    get(key: string): string | undefined
    put(key: string, value: string): Promise<void>
    entries?(): IterableIterator<[string, string]>
    keys?(): IterableIterator<string>
  }) {}

  list(): InboundServerRecord[] {
    const out: InboundServerRecord[] = []
    const entries = this.table.entries
    if (entries === undefined) return out
    // Call through the table (method `this` stays bound); the real KvTable's
    // `entries()` reads instance state.
    for (const [key, raw] of entries.call(this.table)) {
      if (!key.startsWith('in:')) continue
      const parsed = safeParse(raw)
      if (parsed !== undefined) out.push(parsed)
    }
    return out
  }

  get(id: string): InboundServerRecord | undefined {
    const raw = this.table.get(DomainInboundStore.KEY(id))
    return raw === undefined ? undefined : safeParse(raw)
  }

  async save(record: InboundServerRecord): Promise<void> {
    await this.table.put(DomainInboundStore.KEY(record.id), JSON.stringify(record))
  }

  async remove(id: string): Promise<void> {
    await this.table.put(DomainInboundStore.KEY(id), '')
  }
}

function safeParse(raw: string): InboundServerRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as InboundServerRecord
    if (typeof parsed.id !== 'string' || typeof parsed.name !== 'string') return undefined
    return parsed
  } catch {
    return undefined
  }
}

/** Manages the live set of inbound server instances. */
export class InboundServerManager {
  private readonly live = new Map<string, LiveInboundServer>()

  constructor(
    private readonly host: InboundManagerHost,
    private readonly store: DomainInboundStore,
  ) {}

  /** Assemble every persisted instance (skills derived per preset). */
  async boot(): Promise<void> {
    for (const record of this.store.list()) {
      try {
        const skills = await derivePresetSkills(this.host.agentPresets, this.host.skills, record.preset ?? this.host.defaultPresetId)
        const token = await inboundToken(this.host, record)
        const live = assemble(record, skills, token, this.host)
        this.live.set(record.id, live)
        if (record.enabled && token !== undefined) live.routes.enable()
        else if (record.enabled) this.host.logger.warn(`[a2a:${record.id}] bearer token missing; routes stay unpublished`)
      } catch (err) {
        this.host.logger.error(`[a2a:${record.id}] failed to assemble: ${String((err as Error).message)}`)
      }
    }
  }

  list(): readonly LiveInboundServer[] {
    return [...this.live.values()]
  }

  get(id: string): LiveInboundServer | undefined {
    return this.live.get(id)
  }

  /** Create, persist, and assemble a new inbound instance. */
  async add(input: InboundCreateInput): Promise<OpResult & { readonly id?: string }> {
    const id = this.newId(input.name)
    if (this.live.has(id)) return { ok: false, message: `inbound server ${id} already exists` }
    const preset = input.preset ?? this.host.defaultPresetId
    const record: InboundServerRecord = {
      id,
      name: input.name,
      description: input.description,
      version: input.version,
      endpointPath: input.endpointPath ?? `/a2a/${id}`,
      ...(preset !== undefined ? { preset } : {}),
      ...(input.authTokenEnv !== undefined ? { authTokenEnv: input.authTokenEnv } : {}),
      ...(input.trace !== undefined ? { trace: input.trace } : {}),
      enabled: input.enabled ?? true,
    }
    try {
      const skills = await derivePresetSkills(this.host.agentPresets, this.host.skills, preset)
      const token = await inboundToken(this.host, record)
      const live = assemble(record, skills, token, this.host)
      await this.store.save(record)
      this.live.set(id, live)
      if (record.enabled && token !== undefined) live.routes.enable()
      return {
        ok: true,
        message: token === undefined
          ? `inbound server "${record.name}" created; set a Bearer token to publish it`
          : `inbound server "${record.name}" created`,
        id,
      }
    } catch (err) {
      return { ok: false, message: `failed to create inbound server: ${String((err as Error).message)}` }
    }
  }

  /** Persist, rebuild (re-deriving skills), and apply a patch onto a live instance. */
  async update(id: string, patch: Partial<Pick<InboundServerRecord, 'name' | 'description' | 'version' | 'endpointPath' | 'preset' | 'authTokenEnv' | 'trace'>>): Promise<OpResult> {
    const live = this.live.get(id)
    const stored = this.store.get(id)
    if (live === undefined || stored === undefined) return { ok: false, message: `inbound server ${id} not found` }
    const next: InboundServerRecord = {
      ...stored,
      name: patch.name ?? stored.name,
      description: patch.description ?? stored.description,
      version: patch.version ?? stored.version,
      endpointPath: patch.endpointPath ?? stored.endpointPath,
      ...(patch.preset !== undefined ? { preset: patch.preset } : {}),
      ...(patch.authTokenEnv !== undefined ? { authTokenEnv: patch.authTokenEnv } : {}),
      ...(patch.trace !== undefined ? { trace: patch.trace } : {}),
      enabled: stored.enabled,
    }
    try {
      await this.store.save(next)
      const skills = await derivePresetSkills(this.host.agentPresets, this.host.skills, next.preset ?? this.host.defaultPresetId)
      const token = await inboundToken(this.host, next)
      const replaced = assemble(next, skills, token, this.host)
      // Preserve the route registration state while swapping runtime halves.
      const wasEnabled = live.routes.active
      live.dispose()
      this.live.set(id, replaced)
      if ((wasEnabled || next.enabled) && token !== undefined) replaced.routes.enable()
      return { ok: true, message: `inbound server ${id} updated` }
    } catch (err) {
      return { ok: false, message: `failed to update inbound server: ${String((err as Error).message)}` }
    }
  }

  /**
   * Set (or clear) an inbound instance's bearer token. The value is written to
   * the credentials service under this instance's managed env-var name; the
   * record stores only that name and the live instance is rebuilt.
   */
  async setAuth(id: string, token: string | undefined): Promise<OpResult> {
    const live = this.live.get(id)
    const stored = this.store.get(id)
    if (live === undefined || stored === undefined) return { ok: false, message: `inbound server ${id} not found` }
    const credentials = this.host.credentials
    const envName = inboundAuthEnv(id)
    try {
      if (token === undefined || token.length === 0) {
        if (credentials !== undefined) await credentials.unset(envName)
        const { authTokenEnv: _dropped, authToken: _fallback, ...rest } = stored
        await this.store.save(rest)
        const skills = await derivePresetSkills(this.host.agentPresets, this.host.skills, rest.preset ?? this.host.defaultPresetId)
        const replaced = assemble(rest, skills, undefined, this.host)
        live.dispose()
        this.live.set(id, replaced)
        replaced.routes.disable()
        return { ok: true, message: `inbound server ${id} auth cleared; routes unpublished until a token is set` }
      }
      if (credentials !== undefined) {
        await credentials.set(envName, token)
        const next: InboundServerRecord = { ...stored, authTokenEnv: envName }
        await this.store.save(next)
        const skills = await derivePresetSkills(this.host.agentPresets, this.host.skills, next.preset ?? this.host.defaultPresetId)
        const replaced = assemble(next, skills, token, this.host)
        const wasEnabled = live.routes.active
        live.dispose()
        this.live.set(id, replaced)
        if (wasEnabled || next.enabled) replaced.routes.enable()
        return { ok: true, message: `inbound server ${id} auth set (${envName})` }
      }
      // No credentials service (minimal/local composition): keep the token in the
      // local domain record so the forced-Bearer endpoint can still be published.
      const next: InboundServerRecord = { ...stored, authTokenEnv: envName, authToken: token }
      await this.store.save(next)
      const skills = await derivePresetSkills(this.host.agentPresets, this.host.skills, next.preset ?? this.host.defaultPresetId)
      const replaced = assemble(next, skills, token, this.host)
      const wasEnabled = live.routes.active
      live.dispose()
      this.live.set(id, replaced)
      if (wasEnabled || next.enabled) replaced.routes.enable()
      return { ok: true, message: `inbound server ${id} auth set (${envName})` }
    } catch (err) {
      return { ok: false, message: `failed to set inbound auth: ${String((err as Error).message)}` }
    }
  }

  /** Enable/disable an instance's routes. */
  setEnabled(id: string, enabled: boolean): OpResult {
    const live = this.live.get(id)
    if (live === undefined) return { ok: false, message: `inbound server ${id} not found` }
    if (enabled) {
      if (!live.hasAuth) {
        return { ok: false, message: `inbound server ${id} requires a Bearer token before it can be enabled` }
      }
      live.routes.enable()
    } else live.routes.disable()
    const stored = this.store.get(id)
    if (stored !== undefined) {
      void this.store.save({ ...stored, enabled }).catch(() => {})
    }
    return { ok: true, message: `inbound server ${id} ${enabled ? 'enabled' : 'disabled'}` }
  }

  /** Remove, dispose, and unpersist an instance. */
  async remove(id: string): Promise<OpResult> {
    const live = this.live.get(id)
    if (live === undefined) return { ok: false, message: `inbound server ${id} not found` }
    live.dispose()
    this.live.delete(id)
    await this.store.remove(id)
    return { ok: true, message: `inbound server ${id} removed` }
  }

  /** Dispose every instance. */
  disposeAll(): void {
    for (const live of this.live.values()) live.dispose()
    this.live.clear()
  }

  private newId(seed: string): string {
    const slug = seed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'server'
    return `${slug}-${this.host.newId()}`
  }
}

export type { AgentSkill }