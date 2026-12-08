// 共享测试辅助：模拟宿主 ctx + HTTP RPC 桩。
// host 端用 webServer.register 注册 <RPC_CHANNEL>/* 前缀路由（根作用域插件唯一可用方案），
// 测试捕获该 handler，用模拟的 http.IncomingMessage / ServerResponse 发起请求，
// 并把 HTTP 响应 body（{ok, value} 信封）原样交还给断言 —— 与浏览器端 fetch 行为一致。
import http from 'node:http'

export function createHostCtx(overrides) {
  const routes = []

  const webServer = {
    register: (route) => {
      routes.push(route)
      return () => {
        const i = routes.indexOf(route)
        if (i >= 0) routes.splice(i, 1)
      }
    },
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect: (fn) => fn(),
    // 根作用域插件通过 ctx.get('webServer') 获取 webServer，注册 prefix 路由
    get: (name) => (name === 'webServer' ? webServer : undefined),
    webServer,
    ...(overrides || {}),
  }

  function rpc(endpoint, payload, headers) {
    return new Promise((resolve) => {
      const route = routes.find((r) => r.path === '/virtual-router')
      if (!route) {
        resolve({ ok: false, error: { code: 'no-route', message: '/virtual-router 路由未注册' } })
        return
      }
      const req = new http.IncomingMessage(null)
      req.method = 'POST'
      req.url = '/virtual-router/' + endpoint
      req.headers = headers || { 'content-type': 'application/json' }
      const res = {
        statusCode: 200,
        writeHead(code) { this.statusCode = code },
        end(body) {
          let data = null
          try { data = body ? JSON.parse(body) : null } catch { data = null }
          resolve(data ?? { ok: false, error: { code: 'empty', message: 'no body' } })
        },
      }
      req.push(JSON.stringify(payload ?? null))
      req.push(null)
      try {
        Promise.resolve(route.handler(req, res)).catch((e) => {
          resolve({ ok: false, error: { code: 'handler-error', message: String((e && e.message) || e) } })
        })
      } catch (e) {
        resolve({ ok: false, error: { code: 'handler-error', message: String((e && e.message) || e) } })
      }
    })
  }

  return { ctx, rpc, routes }
}

/** 建一个立即失败的 RPC（断言用） */
export function rpcError(result) {
  return { ok: false, error: result && result.error ? result.error : { code: 'unknown', message: String(result) } }
}