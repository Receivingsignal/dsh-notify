// dsh-notify — 客户端(Client half)
// 职责:通过 EventSource 接收宿主端 /dsh-notify 推送,按设置模式播放提示音、
// 闪烁标签页标题、发送 Windows 系统通知;并提供设置面板(输入框左侧 🔔 按钮
// 唤起浮动面板,对话卡片内也有同步面板)。
//
// 加载方式:本文件内容即动态 Cordis 插件的 code.client(一个返回 Cordis Plugin
// 的函数体)。把本文件全部内容粘贴到 cordis_define 的 code.client 字段。

return {
  inject: ['timer'],
  apply(ctx) {
    // ---- 设置(localStorage 持久化,刷新不丢) ----
    const STORAGE_KEY = 'dsh.notify.settings'
    const DEFAULTS = { mode: 'standard', onlyHidden: true, criticalAlways: true }
    let settings = { ...DEFAULTS }
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') settings = { ...DEFAULTS, ...parsed }
      }
    } catch (e) {}
    const persist = () => {
      try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)) } catch (e) {}
    }

    // ---- 状态(诊断用) ----
    const status = { sse: '连接中', notif: '未知', audio: '未知', count: 0, last: '-', e2e: '' }

    // ---- UI 刷新总线:多处 UI(对话卡片/输入框按钮/浮动面板)共享同一状态 ----
    let panelOpen = false
    const uiListeners = new Set()
    const uiRefresh = () => { for (const fn of uiListeners) { try { fn() } catch (e) {} } }
    const useUI = () => {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        const fn = () => force((n) => n + 1)
        uiListeners.add(fn)
        return () => uiListeners.delete(fn)
      }, [])
    }

    // ---- 声音:Web Audio,首次手势解锁(浏览器自动播放策略) ----
    let audioCtx = null
    const ensureAudio = () => {
      try {
        const AC = window.AudioContext || window.webkitAudioContext
        if (!audioCtx && AC) audioCtx = new AC()
        if (audioCtx && audioCtx.state === 'suspended') {
          const p = audioCtx.resume()
          if (p && p.catch) p.catch(() => {})
        }
      } catch (e) {}
    }
    const tone = (freq, start, dur, vol) => {
      try {
        if (!audioCtx) return
        const osc = audioCtx.createOscillator()
        const gain = audioCtx.createGain()
        const t0 = audioCtx.currentTime + start
        osc.type = 'sine'
        osc.frequency.value = freq
        gain.gain.setValueAtTime(0.0001, t0)
        gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)
        osc.connect(gain)
        gain.connect(audioCtx.destination)
        osc.start(t0)
        osc.stop(t0 + dur + 0.05)
      } catch (e) {}
    }
    const playApproval = () => { ensureAudio(); tone(880, 0, 0.22, 0.35); tone(880, 0.3, 0.22, 0.35) }
    const playDone = () => { ensureAudio(); tone(660, 0, 0.2, 0.28); tone(990, 0.18, 0.3, 0.25) }
    const playError = () => { ensureAudio(); tone(330, 0, 0.3, 0.3); tone(330, 0.38, 0.3, 0.3) }
    const playQuestion = () => { ensureAudio(); tone(740, 0, 0.18, 0.3); tone(988, 0.22, 0.28, 0.3) }

    // ---- 系统通知(Windows 上弹 toast 并点亮任务栏图标) ----
    const notifSupported = () => typeof Notification !== 'undefined'
    const requestNotifPermission = () => {
      try {
        if (!notifSupported() || Notification.permission !== 'default') return
        const p = Notification.requestPermission()
        if (p && p.catch) p.catch(() => {})
      } catch (e) {}
    }
    const showNotification = (title, body) => {
      try {
        if (!notifSupported() || Notification.permission !== 'granted') return
        const n = new Notification(title, { body, tag: 'dsh-notify', silent: true })
        if (n && typeof n.close === 'function') ctx.timeout(() => { try { n.close() } catch (e) {} }, 10000)
      } catch (e) {}
    }

    // ---- 标题闪烁(任务栏吸引注意;隐藏标签页定时器受限,系统通知为主) ----
    let flashing = false
    let flashDispose = null
    let flashOriginal = ''
    const stopFlash = () => {
      if (flashDispose) { flashDispose(); flashDispose = null }
      if (flashOriginal && document.title !== flashOriginal) document.title = flashOriginal
      flashing = false
    }
    const flashTitle = (prefix) => {
      if (flashing) return
      flashing = true
      flashOriginal = document.title
      let on = false
      flashDispose = ctx.interval(() => {
        on = !on
        document.title = on ? prefix + flashOriginal : flashOriginal
      }, 800)
      ctx.timeout(() => stopFlash(), 12000)
    }

    // ---- 事件分发 ----
    const away = () => typeof document !== 'undefined' && (document.hidden || !document.hasFocus())
    const handle = (ev) => {
      try {
        if (!ev || typeof ev.kind !== 'string') return
        status.count += 1
        status.last = ev.kind
        uiRefresh()
        if (ev.kind === 'test-ping') {
          status.e2e = '✅ 通道正常(收到宿主广播)'
          uiRefresh()
          if (settings.mode === 'standard') playApproval()
          flashTitle('✓ 测试 ')
          showNotification('DSH 端到端测试', '浏览器已通过 SSE 收到宿主广播')
          return
        }
        if (settings.mode === 'off') return
        const critical = ev.kind === 'approval' || ev.kind === 'agent-error' || ev.kind === 'question'
        if (settings.onlyHidden && !away() && !(critical && settings.criticalAlways)) return
        const standard = settings.mode === 'standard'
        if (ev.kind === 'approval') {
          const parts = []
          if (ev.tool) parts.push('工具: ' + ev.tool)
          if (ev.reason) parts.push(ev.reason)
          if (standard) playApproval()
          flashTitle('⚠ 需确认 ')
          showNotification('⚠ DSH 需要确认', parts.join('\n'))
        } else if (ev.kind === 'question') {
          const body = typeof ev.text === 'string' && ev.text ? ev.text.slice(0, 200) : '模型提出了一个问题,请在页面选择'
          if (standard) playQuestion()
          flashTitle('❓ 需要回答 ')
          showNotification('❓ DSH 需要你回答', body)
        } else if (ev.kind === 'task-done') {
          if (standard) playDone()
          flashTitle('✓ 完成 ')
          showNotification('✓ DSH 任务完成', '用时 ' + Math.round((ev.durationMs || 0) / 1000) + ' 秒')
        } else if (ev.kind === 'sub-done') {
          const ok = ev.stopReason === 'completed'
          if (standard) (ok ? playDone() : playError())
          flashTitle('✓ 子任务 ')
          showNotification(ok ? '✓ 子任务完成' : '⚠ 子任务异常', (ev.provider ? '来源: ' + ev.provider + ' ' : '') + (ok ? '' : '(停止原因: ' + ev.stopReason + ')'))
        } else if (ev.kind === 'job-done') {
          if (standard) playDone()
          flashTitle('✓ 后台任务 ')
          showNotification('✓ 后台任务完成', ev.label || ev.id || '')
        } else if (ev.kind === 'agent-error') {
          if (standard) playError()
          flashTitle('✖ 出错 ')
          showNotification('✖ DSH 任务出错', '某一步执行出错,请查看会话')
        }
      } catch (e) {}
    }

    // ---- SSE 通道(同源,后台标签页也能收到) ----
    ctx.effect(() => {
      let es = null
      try {
        const base = (window.location.pathname || '/').replace(/[^/]*$/, '')
        const url = window.location.origin + base + 'dsh-notify'
        es = new EventSource(url)
        es.onopen = () => { status.sse = '已连接'; uiRefresh() }
        es.onerror = () => { status.sse = '断开(自动重连中)'; uiRefresh() }
        es.onmessage = (e) => {
          try { handle(JSON.parse(e.data)) } catch (err) {}
        }
      } catch (e) {
        status.sse = '创建失败: ' + String(e && e.message || e)
      }
      return () => { if (es) es.close() }
    })

    // ---- 首次手势解锁音频 + 请求通知权限 ----
    ctx.effect(() => {
      const unlock = () => { ensureAudio(); requestNotifPermission(); uiRefresh() }
      window.addEventListener('pointerdown', unlock)
      window.addEventListener('keydown', unlock)
      return () => {
        window.removeEventListener('pointerdown', unlock)
        window.removeEventListener('keydown', unlock)
      }
    })

    // ---- 卸载时恢复标题并关闭 AudioContext(避免 Chrome 每页 6 个上限) ----
    ctx.effect(() => () => {
      stopFlash()
      if (audioCtx && typeof audioCtx.close === 'function') { try { audioCtx.close() } catch (e) {} audioCtx = null }
    })

    // ---- 面板内容(对话卡片与浮动面板共用) ----
    const MODES = [['off', '关闭'], ['low', '低骚扰'], ['standard', '标准']]
    const MODE_LABEL = { off: '关闭', low: '低骚扰', standard: '标准' }
    const btnStyle = (active) => ({
      padding: '2px 10px',
      borderRadius: '6px',
      border: '1px solid rgba(128,128,128,0.45)',
      background: active ? 'rgba(80,140,255,0.3)' : 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: '12px',
    })
    const Panel = () => {
      useUI()
      const e2e = () => {
        status.e2e = '测试中...'
        uiRefresh()
        const p = host.call('notify/test')
        if (p && p.catch) p.catch(() => { status.e2e = '❌ RPC 调用失败'; uiRefresh() })
        ctx.timeout(() => {
          if (status.e2e === '测试中...') { status.e2e = '❌ 3 秒内未收到广播'; uiRefresh() }
        }, 3000)
      }
      const test = () => {
        ensureAudio()
        if (settings.mode === 'standard') playApproval()
        flashTitle('⚠ 测试 ')
        showNotification('DSH 通知测试', '看到这条说明系统通知已开启')
      }
      const notifLabel = (() => {
        if (!notifSupported()) return '不支持'
        if (Notification.permission === 'granted') return '已授权'
        if (Notification.permission === 'denied') return '被拒绝(点地址栏🔔允许)'
        return '未请求(点击页面后请求)'
      })()
      const audioLabel = audioCtx ? (audioCtx.state === 'running' ? '已解锁' : audioCtx.state) : '未解锁(点击页面)'
      const statusLine = 'SSE:' + status.sse + ' | 通知:' + notifLabel + ' | 音频:' + audioLabel + ' | 收到 ' + status.count + ' 条(最近:' + status.last + ')'
      return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '4px 0', fontSize: '12px' } },
        React.createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
          React.createElement('span', { style: { fontWeight: 600 } }, '🔔 通知提醒'),
          ...MODES.map(([m, label]) => React.createElement('button', {
            key: m,
            onClick: () => { settings.mode = m; persist(); uiRefresh() },
            style: btnStyle(settings.mode === m),
          }, label)),
          React.createElement('label', { key: 'onlyHidden', style: { display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
            React.createElement('input', {
              type: 'checkbox',
              checked: settings.onlyHidden,
              onChange: () => { settings.onlyHidden = !settings.onlyHidden; persist(); uiRefresh() },
            }),
            '仅未聚焦时提醒(完成类)',
          ),
          React.createElement('label', { key: 'critical', style: { display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
            React.createElement('input', {
              type: 'checkbox',
              checked: settings.criticalAlways,
              onChange: () => { settings.criticalAlways = !settings.criticalAlways; persist(); uiRefresh() },
            }),
            '审批/出错/提问始终提醒',
          ),
          React.createElement('button', { key: 'e2e', onClick: e2e, style: btnStyle(false) }, '端到端测试'),
          React.createElement('button', { key: 'test', onClick: test, style: btnStyle(false) }, '本地测试'),
        ),
        React.createElement('div', { key: 'status', style: { opacity: 0.75 } }, statusLine),
        React.createElement('div', { key: 'e2eres', style: { color: status.e2e.indexOf('✅') === 0 ? '#3c9' : status.e2e ? '#e55' : 'inherit' } }, status.e2e),
      )
    }

    // ---- 常驻入口:输入框左侧 🔔 按钮,随时唤起浮动面板 ----
    const slots = ctx.get('slots')
    if (slots === undefined) return
    slots.inject('conversation.input.left', () => slots.register(
      { name: 'conversation.input.left', id: 'notif-toggle' },
      () => {
        useUI()
        return React.createElement('button', {
          onClick: () => { panelOpen = !panelOpen; uiRefresh() },
          title: '通知提醒设置',
          style: {
            padding: '2px 8px',
            borderRadius: '6px',
            border: '1px solid rgba(128,128,128,0.45)',
            background: panelOpen ? 'rgba(80,140,255,0.25)' : 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            fontSize: '12px',
          },
        }, '🔔 ' + (MODE_LABEL[settings.mode] || '标准'))
      },
    ))

    // ---- 浮动设置面板 ----
    slots.inject('shell.overlay', () => slots.register(
      { name: 'shell.overlay', id: 'notif-panel' },
      () => {
        useUI()
        if (!panelOpen) return null
        return React.createElement('div', {
          style: {
            position: 'fixed',
            top: '52px',
            right: '12px',
            zIndex: 9999,
            maxWidth: '440px',
            background: 'Canvas',
            color: 'CanvasText',
            border: '1px solid rgba(128,128,128,0.5)',
            borderRadius: '10px',
            padding: '10px 12px',
            boxShadow: '0 6px 24px rgba(0,0,0,0.3)',
          },
        },
          React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            React.createElement('span', { style: { fontWeight: 600, fontSize: '12px' } }, '🔔 通知提醒设置'),
            React.createElement('button', {
              onClick: () => { panelOpen = false; uiRefresh() },
              style: {
                border: 'none',
                background: 'transparent',
                cursor: 'pointer',
                fontSize: '14px',
                color: 'inherit',
                padding: '0 4px',
              },
            }, '✕'),
          ),
          React.createElement(Panel),
        )
      },
    ))

    // ---- 对话卡片内面板(保留,与浮动面板实时同步) ----
    slots.inject('tool.view.cordis', () => slots.register(
      { name: 'tool.view.cordis', key: 'self' },
      () => React.createElement(Panel),
    ))
  },
}
