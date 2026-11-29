// 共享 RPC 通道定义（主进程半与浏览器半共用）
export const RPC_CHANNEL = '/virtual-router'

export type Endpoint =
  | 'getState'
  | 'getUsage'
  | 'rescan'
  | 'updateChain'
  | 'setConfig'
  | 'addExtraModel'
  | 'removeExtraModel'
  | 'resetCool'
  | 'toggleModel'

/** 降级策略 */
export type Strategy = 'seq' | 'availability' | 'round-robin' | 'random'

export type RpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

export interface StateSnapshot {
  runtimeConfig: {
    strategy: string
    seqChain: string[]
    cooldownMs: number
    rateLimitCooldownMs: number
    maxTry: number
    extraModels: string[]
    disabledModels: string[]
    /** 模型不存在时是否自动加入冷却池 */
    coolDeadModels?: boolean
  }
  pool: string[]
  cooling: Array<{ modelId: string; coolUntil: number; reason?: { kind: string; code: string; msg: string; at: number; recoveryAt?: number | null } | null }>
}