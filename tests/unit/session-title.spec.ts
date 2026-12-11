/**
 * Inbound A2A sessions are titled from their first prompt. The host
 * session-title service only auto-titles `source.kind === 'user'`; A2A uses its
 * own producer kind, so the inbound manager renames explicitly.
 */
import { describe, expect, it, vi } from 'vitest'
import { inboundSessionTitle, nameInboundSession } from '../../src/servers/inbound-manager.ts'

function hostWith(services: Record<string, unknown>) {
  return {
    ctx: {
      reflect: { get: () => undefined },
      get: (name: string) => services[name],
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as never
}

describe('inbound session title', () => {
  it('builds a short, prefixed, UTF-8-safe title from the first prompt', () => {
    const title = inboundSessionTitle('投递测试', '只处理 明阳电路 的一张票：473bb8791fb3\n不要提交，另外再补一句更长的话用来触发截断')
    expect(title.startsWith('投递测试 · 只处理 明阳电路')).toBe(true)
    expect(title.endsWith('…')).toBe(true)
    expect(Buffer.byteLength(title, 'utf8')).toBeLessThanOrEqual(80)
    expect(inboundSessionTitle('投递测试', '   \n\t ')).toBe('投递测试 · A2A 任务')
  })

  it('renames the freshly opened live session', () => {
    const rename = vi.fn()
    const session = { id: 'ses_1' }
    const host = hostWith({ sessionTitle: { rename, get: () => undefined } })
    nameInboundSession(host, { id: 'srv', name: '投递测试' }, {
      sessionId: 'a2a-srv-ctx', firstPrompt: '帮我填 明阳电路 的表', session,
    })
    expect(rename).toHaveBeenCalledWith(session, '投递测试 · 帮我填 明阳电路 的表')
  })

  it('falls back to ctx.sessions.get when the hook has no session object', () => {
    const rename = vi.fn()
    const session = { id: 'ses_2' }
    const host = hostWith({
      sessionTitle: { rename, get: () => undefined },
      sessions: { get: (id: string) => id === 'a2a-srv-ctx' ? session : undefined },
    })
    nameInboundSession(host, { id: 'srv', name: '投递测试' }, {
      sessionId: 'a2a-srv-ctx', firstPrompt: '继续填表',
    })
    expect(rename).toHaveBeenCalledWith(session, '投递测试 · 继续填表')
  })

  it('never overwrites a title the user already set', () => {
    const rename = vi.fn()
    const host = hostWith({
      sessionTitle: { rename, get: () => ({ source: { kind: 'user' } }) },
    })
    nameInboundSession(host, { id: 'srv', name: '投递测试' }, {
      sessionId: 'a2a-srv-ctx', firstPrompt: '任务', session: { id: 'ses_3' },
    })
    expect(rename).not.toHaveBeenCalled()
  })

  it('does nothing when the host has no session-title service', () => {
    const host = hostWith({})
    expect(() => nameInboundSession(host, { id: 'srv', name: '投递测试' }, {
      sessionId: 'a2a-srv-ctx', firstPrompt: '任务', session: { id: 'ses_4' },
    })).not.toThrow()
  })
})
