// dsh-notify — 宿主端(Host half)
// 职责:监听 DSH 事件,通过 SSE 路由 /dsh-notify 向浏览器推送通知事件。
//
// 加载方式:本文件内容即动态 Cordis 插件的 code.host(一个返回 Cordis Plugin
// 的函数体)。在 DSH 会话中执行 cordis_define 时,把本文件全部内容粘贴到
// code.host 字段;src/client.js 内容粘贴到 code.client 字段。详见 README.md。

return {
  inject: ['timer'],
  apply(ctx) {
    const webServer = ctx.get('webServer')
    if (webServer === undefined) return

    // ---- SSE 推送枢纽:客户端 EventSource 自动重连 ----
    let seq = 0
    const clients = new Set()
    const broadcast = (payload) => {
      const line = 'data: ' + JSON.stringify({ seq: ++seq, ts: Date.now(), ...payload }) + '\n\n'
      for (const res of clients) {
        try { res.write(line) } catch (e) { clients.delete(res) }
      }
    }

    ctx.effect(() => {
      const dispose = webServer.register({
        kind: 'exact',
        path: '/dsh-notify',
        handler(req, res) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
          })
          res.write('retry: 2000\n\n')
          clients.add(res)
          const onClose = () => clients.delete(res)
          req.on('close', onClose)
          res.on('close', onClose)
        },
      })
      return () => {
        dispose()
        for (const res of clients) { try { res.end() } catch (e) {} }
        clients.clear()
      }
    })

    // ---- 本会话 id ----
    let mySessionId = null
    const agents = ctx.get('agents')
    if (agents !== undefined && typeof agents.currentInitiator === 'function') {
      try {
        const initiator = agents.currentInitiator()
        if (initiator && initiator.id) mySessionId = String(initiator.id)
      } catch (e) {}
    }

    // ---- 轮询会话日志:审批(approval/asked)与模型提问(ask_user_question 的 tool/call) ----
    // 为什么轮询而不是监听事件?
    //   approval/request 事件按 req.agent 路由派发,动态插件所在作用域收不到;
    //   session/event 只派发给无作用域标签的监听器,同样收不到。
    //   但审批与工具调用的审计事件都会写入本会话日志,通过 sessionPersistence
    //   readFrom 增量读取(纯数据 API,不触碰其他 Context),即可可靠发现。
    const sessionPersistence = ctx.get('sessionPersistence')
    let lastSeq = -1
    let initialized = false
    const extractQuestionText = (raw) => {
      try {
        if (typeof raw !== 'string') return ''
        const parsed = JSON.parse(raw)
        const questions = parsed && Array.isArray(parsed.questions) ? parsed.questions : []
        if (!questions.length) return ''
        const texts = []
        for (const q of questions) {
          if (q && typeof q.question === 'string' && q.question) {
            texts.push(q.header && typeof q.header === 'string' && q.header ? '[' + q.header + '] ' + q.question : q.question)
          }
        }
        return texts.join('; ')
      } catch (e) {
        return ''
      }
    }
    const pollEvents = () => {
      if (!mySessionId || !sessionPersistence) return
      const p = sessionPersistence.readFrom(mySessionId, Math.max(0, lastSeq))
      if (!p || typeof p.then !== 'function') return
      p.then((result) => {
        try {
          const events = result && result.events ? result.events : []
          if (!events.length) return
          let max = lastSeq
          for (const ev of events) {
            if (typeof ev.seq === 'number' && ev.seq > max) max = ev.seq
          }
          // 首轮只做基线,不重放历史事件
          if (!initialized) {
            initialized = true
            lastSeq = max
            return
          }
          for (const ev of events) {
            if (typeof ev.seq !== 'number' || ev.seq <= lastSeq) continue
            if (ev.type === 'approval/asked') {
              const data = ev.data || {}
              const tool = typeof data.toolName === 'string' ? data.toolName : ''
              const reason = typeof data.reason === 'string' ? data.reason : ''
              broadcast({ kind: 'approval', tool, reason })
            } else if (ev.type === 'tool/call' && ev.data && ev.data.name === 'ask_user_question') {
              const text = extractQuestionText(ev.data.arguments)
              broadcast({ kind: 'question', text })
            }
          }
          lastSeq = max
        } catch (e) {}
      }, () => {})
    }
    ctx.effect(() => ctx.interval(pollEvents, 1500))

    // ---- 长任务完成(running -> idle,短任务不打扰) ----
    const runStart = new Map()
    const lastDoneAt = new Map()
    const MIN_RUN_MS = 5000
    const DONE_COOLDOWN_MS = 20000
    ctx.on('agent/status', (payload) => {
      try {
        const agent = payload && payload.agent
        const status = payload && payload.status
        if (!agent || !status) return
        const id = String(agent.id)
        if (mySessionId === null) mySessionId = id
        const now = Date.now()
        if (status === 'running') {
          runStart.set(id, now)
          return
        }
        const started = runStart.get(id)
        runStart.delete(id)
        if (started === undefined || now - started < MIN_RUN_MS) return
        const last = lastDoneAt.get(id) || 0
        if (now - last < DONE_COOLDOWN_MS) return
        lastDoneAt.set(id, now)
        broadcast({ kind: 'task-done', durationMs: now - started })
      } catch (e) {}
    })

    // ---- 步骤出错:滑动窗口 2 分钟最多 5 次 ----
    const errorTimes = new Map()
    const ERROR_WINDOW_MS = 120000
    const ERROR_MAX = 5
    ctx.on('agent/error', (payload) => {
      try {
        const agent = payload && payload.agent
        if (!agent) return
        const id = String(agent.id)
        const now = Date.now()
        const times = (errorTimes.get(id) || []).filter((t) => now - t < ERROR_WINDOW_MS)
        if (times.length >= ERROR_MAX) {
          errorTimes.set(id, times)
          return
        }
        times.push(now)
        errorTimes.set(id, times)
        broadcast({ kind: 'agent-error' })
      } catch (e) {}
    })

    // ---- 子任务结算 ----
    ctx.on('subagent/end', (info) => {
      try {
        if (!info || info.stopReason === 'aborted') return
        broadcast({
          kind: 'sub-done',
          provider: info.provider ? String(info.provider) : '',
          stopReason: info.stopReason ? String(info.stopReason) : '',
        })
      } catch (e) {}
    })

    // ---- 后台任务结算 ----
    const jobs = ctx.get('jobs')
    if (jobs !== undefined && typeof jobs.onJobDone === 'function') {
      ctx.effect(() => jobs.onJobDone((snapshot) => {
        try {
          if (!snapshot) return
          broadcast({
            kind: 'job-done',
            id: snapshot.id ? String(snapshot.id) : '',
            label: snapshot.label ? String(snapshot.label) : '',
            detail: snapshot.detail ? String(snapshot.detail) : '',
          })
        } catch (e) {}
      }))
    }

    // ---- 端到端测试 RPC:客户端点按钮 → 宿主广播 test-ping ----
    ctx.effect(() => harness.handle('notify/test', async () => {
      broadcast({ kind: 'test-ping' })
      return { ok: true }
    }))

    console.log('[dsh-notify] host ready')
  },
}
