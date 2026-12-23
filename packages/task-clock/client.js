// The DSH module loader supplies the same React instance as the Plugins page.
window.__ModuleLoader__.load({
  id: '@onlyfeng/dsh-task-clock',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ns = 'taskClock'
    const zh = {
      title: 'Astra 持续模式', refresh: '重新检测', loading: '正在读取可用模型…',
      provider: '提供方', model: '模型', auto: '自动 · 所有兼容的提供方和模型',
      fixed: '只为所选模型添加 Persistent 档。其他模型的普通档位不受影响。',
      hint: '选择下列模型后，使用 /persistent 切换当前会话，或直接选择 Persistent 档。',
      limit: '每轮任务时限', rolling: '自动续期（默认）', minutes: ' 分钟', hours: ' 小时',
      durationHint: '仅对新任务生效。固定时限从首次进入 Persistent 开始，等待和恢复均计时。到期停止后续调度，已运行的操作可能稍后返回。',
      configuration: '缓存前缀（实验）', legacyWire: '标准', stableWire: '稳定前缀',
      configurationHint: '仅适用于同时支持 configuration_update、additional_tools 和 disabled 的 Responses 网关。自动检测会对所有兼容模型启用。仅需一条线路时，请固定模型。恢复任务、历史中已有时钟调用或工具变化时会回到标准协议。网关拒绝后显示原错误。',
      configurationPreserved: '已保留稳定前缀设置。恢复自动检测时，所有兼容模型都会启用该设置。',
      save: '保存选择', saving: '正在保存…', saved: '已保存', reset: '撤销更改',
      unavailable: '请先启用任务时钟插件。', readOnly: '当前配置只读。',
      missing: '选择的模型当前不可用。请检查凭据，或改选其他模型。',
      empty: '未找到可用的 Astra 模型。请先在「设置 → 模型」添加 Responses 提供方，配置模型和凭据，再重新检测。',
      error: '无法读取模型目录，请重新检测。', conflict: '保存失败或配置已更新，请重新检测后再试。',
      generic: '正在使用通用时钟，已保留原有配置。',
      inactive: 'Astra 持续模式已关闭。', enable: '启用自动检测',
      incomplete: '指定的提供方或模型为空。请恢复自动检测后重新选择。', restore: '恢复自动检测',
      active: '已注册', available: '可选择', protocol: '需要 Responses 协议', role: '需要 developer 消息',
      efforts: '需要兼容的普通推理档位', unknown: '未通过本机检查',
      scope: '本机检查只读取模型目录和配置。网关还需接受 disabled 档和工具调用。',
      pending: '配置已变化，请撤销更改后重新选择。', partial: '部分提供方未能加载，请检查模型设置。',
    }
    const en = {
      title: 'Astra Persistent', refresh: 'Check again', loading: 'Reading available models…',
      provider: 'Provider', model: 'Model', auto: 'Automatic · All compatible providers and models',
      fixed: 'Offer Persistent only for the selected model. Fixed efforts remain available.',
      hint: 'Choose a listed model, then use /persistent in this conversation or select the Persistent effort.',
      limit: 'Time limit per task', rolling: 'Auto-renew (default)', minutes: ' min', hours: ' h',
      durationHint: 'Applies to new tasks. A fixed limit starts on first entering Persistent and includes waits and recovery. Scheduling stops at the limit. Work in progress may finish later.',
      configuration: 'Cache prefix (experimental)', legacyWire: 'Standard', stableWire: 'Stable prefix',
      configurationHint: 'Requires a Responses gateway supporting configuration_update, additional_tools and disabled. Automatic detection applies to all compatible models. Pin a model to limit the scope. Recovery, earlier clock calls or tool changes use the standard protocol. Gateway errors remain visible.',
      configurationPreserved: 'The stable prefix setting is saved. Restoring automatic detection will enable it for all compatible models.',
      save: 'Save selection', saving: 'Saving…', saved: 'Saved', reset: 'Discard changes',
      unavailable: 'Enable the task clock plugin first.', readOnly: 'These settings are read-only.',
      missing: 'The selected model is unavailable. Check the credential or choose another model.',
      empty: 'No Astra models are available. Add a Responses provider, model and credential in Settings → Models, then check again.',
      error: 'Could not read the model catalog. Please check again.', conflict: 'The write failed or the settings changed. Refresh and try again.',
      generic: 'The existing generic clock is still configured.',
      inactive: 'Astra Persistent is off.', enable: 'Enable automatic detection',
      incomplete: 'The saved provider or model is missing. Restore automatic detection to select again.', restore: 'Restore automatic detection',
      active: 'Registered', available: 'Available', protocol: 'Requires Responses', role: 'Requires developer messages',
      efforts: 'Requires a compatible fixed effort', unknown: 'Local check failed',
      scope: 'Checks use local model metadata. The gateway must also accept disabled effort and tool calls.',
      pending: 'Settings changed. Discard your edits and select again.', partial: 'Some providers could not load. Check your model settings.',
    }

    const selectable = row => row.status === 'active' || row.status === 'available'
    const current = value => value.astraClock ?? (value.provider == null && value.model == null ? 'auto' : 'off')
    // Only an effort returned by the actual model catalog counts as registered.
    // Match by both provider and model. An unrelated failure on the same
    // provider must not hide a serviceable model.
    function candidates(catalog, checks, value) {
      const routes = new Map(checks.map(row => [JSON.stringify([row.provider, row.model]), row.status]))
      const rows = []
      for (const group of catalog.groups) {
        if (group.id === value.legacyProvider) continue
        for (const model of group.models) {
          let status = routes.get(JSON.stringify([group.id, model.id]))
          if (!status) continue
          const has = id => model.reasoning?.efforts?.some(level => level.id === id)
          if (status === 'available') {
            if (!['low', 'medium', 'high', 'xhigh', 'max'].some(has)) status = 'efforts'
            else if (has('persistent')) status = 'active'
            else if (current(value) !== 'local' || (group.id === value.provider && model.id === value.model)) status = 'unknown'
          }
          rows.push({ provider: group.id, name: group.name, model: model.id, status })
        }
      }
      return rows
    }

    function operations(target, value) {
      const set = (key, v) => ({ op: 'set', path: [key], value: v })
      const ops = []
      if (!target.provider) {
        if (current(value) !== 'auto') ops.push(set('astraClock', 'auto'))
      } else if (current(value) !== 'local' || target.provider !== value.provider || target.model !== value.model) {
        ops.push(set('astraClock', 'local'), set('provider', target.provider), set('model', target.model),
          set('useModelDefault', true))
        if (value.legacyProvider && !value.legacyModel && value.model) ops.push(set('legacyModel', value.model))
      }
      if (target.configuration !== undefined && target.configuration !== (value.astraConfigurationUpdate === true)) {
        ops.push(target.configuration ? set('astraConfigurationUpdate', true) : { op: 'unset', path: ['astraConfigurationUpdate'] })
      }
      if (target.duration !== undefined && target.duration !== (value.astraMaxDurationMs ?? 0)) {
        ops.push(target.duration ? set('astraMaxDurationMs', target.duration) : { op: 'unset', path: ['astraMaxDurationMs'] })
      }
      return ops
    }

    async function readChecks(signal) {
      const result = await window.fetch('api/onlyfeng.task-clock.models', { cache: 'no-store', mode: 'same-origin', signal })
      if (!result.ok) throw new Error('catalog')
      return result.json()
    }

    function connect(ctx, inspect = readChecks) {
      const form = ctx.configForms.get('task-clock')
      async function list(value) {
        const signal = AbortSignal.timeout(15_000)
        const [catalog, checks] = await Promise.race([
          Promise.all([ctx.remote.models.catalog(), inspect(signal)]),
          new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
        ])
        if (!catalog.ok) throw new Error('catalog')
        return {
          rows: candidates(catalog.value, checks, value),
          partial: !!catalog.value.failures?.length,
        }
      }
      return {
        list,
        snapshot: () => form.getSnapshot(),
        subscribe: listener => form.subscribe(listener),
        async save(target, state) {
          const ops = operations(target, state.value)
          if (!ops.length) return true
          // The clock revision does not cover provider edits in another window.
          if (target.provider && ops.some(op => op.path[0] === 'provider')) {
            const { rows } = await list(state.value)
            if (!rows.some(row => selectable(row) && row.provider === target.provider && row.model === target.model)) return false
          }
          return form.mutate(ops, state.revision)
        },
      }
    }

    const line = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }
    const split = { ...line, justifyContent: 'space-between' }
    const muted = { fontSize: 13, color: 'var(--dsw-alias-label-secondary, inherit)', lineHeight: 1.55 }
    const control = { minWidth: 0, minHeight: 34, padding: '6px 10px', borderRadius: 8, fontSize: 13,
      color: 'inherit', backgroundColor: 'var(--dsw-alias-bg-primary, Canvas)', border: '1px solid color-mix(in srgb, currentColor 18%, transparent)' }
    function button(label, onClick, disabled, primary = false) {
      const style = { ...control, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.55 : 1,
        ...(primary ? { color: '#fff', backgroundColor: '#315bd6', borderColor: 'transparent' } : {}) }
      return h('button', { type: 'button', disabled, style, onClick }, label)
    }
    function field(label, value, choices, onChange, disabled) {
      return h('label', { style: { display: 'grid', flex: '1 1 210px', minWidth: 0, gap: 6 } },
        h('span', { style: muted }, label),
        h('select', { value, disabled, style: { ...control, width: '100%' }, onChange: e => onChange(e.target.value) },
          ...choices.map(([key, text]) => h('option', { key, value: key }, text))))
    }
    function Page({ t, clock }) {
      const state = React.useSyncExternalStore(clock.subscribe, clock.snapshot)
      const [draft, setDraft] = React.useState(null)
      const [info, setInfo] = React.useState(null)
      const [message, notify] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [generation, reload] = React.useReducer(n => n + 1, 0)
      const value = state.value ?? {}
      const mode = current(value)
      // An incomplete local route cannot start the compatibility endpoint.
      // Offer a direct repair even when the picker would have just one option.
      const incomplete = mode === 'local' && (!value.provider?.trim() || !value.model?.trim())
      React.useEffect(() => {
        if (state.status !== 'ready' || mode === 'off' || incomplete) return
        let live = true
        setInfo(null)
        clock.list(state.value).then(data => { if (live) setInfo(data) }, () => { if (live) setInfo({ error: true }) })
        return () => { live = false }
      }, [state.status, state.revision, mode, incomplete, generation, clock])
      if (state.status !== 'ready') return h('p', { style: muted }, t(state.status === 'loading' ? 'loading' : 'unavailable'))
      async function commit(target) {
        if (!state.writable || saving) return
        setSaving(true)
        try {
          if (!await clock.save(target, state)) throw new Error('conflict')
          setDraft(null)
          notify('saved')
        } catch { notify('conflict') }
        finally { setSaving(false); reload() }
      }
      if (mode === 'off' || incomplete) {
        const preserved = value.astraConfigurationUpdate === true
          ? h('p', { style: muted }, t('configurationPreserved')) : null
        if (!incomplete && value.provider?.trim() && value.model?.trim() && !value.legacyProvider) {
          return h('div', { style: { display: 'grid', gap: 10 } }, h('p', { style: muted }, t('generic')), preserved)
        }
        const notice = !state.writable ? 'readOnly' : message === 'conflict' ? 'conflict' : incomplete ? 'incomplete' : 'inactive'
        return h('div', { style: { display: 'grid', gap: 10 } },
          h('div', { style: split },
            h('span', { style: muted, role: 'status' }, t(notice)),
            button(t(saving ? 'saving' : incomplete ? 'restore' : 'enable'), () => commit({}), !state.writable || saving)),
          preserved)
      }
      const rows = info?.rows ?? []
      const choices = rows.filter(selectable)
      const selected = draft ?? (mode === 'auto' ? { provider: '', model: '' } : value)
      const provider = selected.provider ?? ''
      const model = selected.model ?? ''
      const duration = draft?.duration ?? value.astraMaxDurationMs ?? 0
      const configuration = draft?.configuration ?? (value.astraConfigurationUpdate === true)
      const durations = new Map([[0, t('rolling')], [900000, '15' + t('minutes')], [1800000, '30' + t('minutes')]])
      for (const hours of [1, 2, 4, 8, 12, 24, 48]) durations.set(hours * 3600000, hours + t('hours'))
      if (value.astraMaxDurationMs && !durations.has(value.astraMaxDurationMs)) {
        durations.set(value.astraMaxDurationMs, value.astraMaxDurationMs + ' ms')
      }
      const stale = draft && draft.revision !== state.revision
      const valid = !provider || (!info?.error && choices.some(r => r.provider === provider && r.model === model))
      const disabled = !state.writable || saving || !info
      // A failed catalog must not trap a pinned route in experimental mode.
      const revert = mode === 'local' && value.astraConfigurationUpdate === true && !configuration &&
        provider === value.provider && model === value.model && duration === (value.astraMaxDurationMs ?? 0)
      const canSave = !disabled && draft && !stale && (valid || revert)
      const providers = new Map([['', t('auto')]])
      for (const r of choices) providers.set(r.provider, r.name === r.provider ? r.name : r.name + ' · ' + r.provider)
      if (!providers.has(provider)) providers.set(provider, provider)
      const models = new Map(choices.filter(r => r.provider === provider).map(r => [r.model, r.model]))
      if (provider && !models.has(model)) models.set(model, model)
      function edit(provider, model, nextDuration = duration, nextConfiguration = configuration) {
        setDraft({ provider, model, duration: nextDuration, configuration: nextConfiguration, revision: draft?.revision ?? state.revision })
        notify('')
      }
      function save() {
        if (!canSave) return
        return commit(draft)
      }
      const notice = stale ? 'pending' : !info ? 'loading' : info.error ? 'error' : !state.writable ? 'readOnly' :
        !valid ? 'missing' : !rows.length ? 'empty' : info.partial ? 'partial' : message
      return h('div', { style: { display: 'grid', gap: 14, minWidth: 0, overflowWrap: 'anywhere' }, 'data-astra-settings': true },
        h('div', { style: split }, h('strong', { style: { fontSize: 16 } }, t('title')),
          button(t('refresh'), () => { reload(); notify('') }, saving || !info)),
        h('div', { style: line },
          field(t('provider'), provider, [...providers], key => edit(key, choices.find(r => r.provider === key)?.model ?? ''), disabled),
          provider && field(t('model'), model, [...models], id => edit(provider, id), disabled || !!info.error)),
        h('div', { style: muted }, t(provider ? 'fixed' : 'hint')),
        ...rows.map(row => h('div', { key: JSON.stringify([row.provider, row.model]), style: split },
          h('span', { style: { fontSize: 13 } }, row.provider + ' / ' + row.model),
          h('span', { style: { ...muted, fontWeight: 500, ...(row.status === 'active' ? { color: 'var(--dsw-alias-label-positive, #16835c)' } : {}) } }, t(row.status)))),
        h('div', { style: muted }, t('scope')),
        field(t('configuration'), String(configuration), [['false', t('legacyWire')], ['true', t('stableWire')]],
          key => edit(provider, model, duration, key === 'true'), disabled),
        h('div', { style: muted }, t('configurationHint')),
        field(t('limit'), duration, [...durations], key => edit(provider, model, Number(key)), disabled || !valid),
        h('div', { style: muted }, t('durationHint')),
        h('div', { style: split },
          h('span', { style: muted, role: 'status' }, notice && t(notice)),
          draft && h('div', { style: line },
            button(t('reset'), () => { setDraft(null); notify('') }, saving),
            button(t(saving ? 'saving' : 'save'), save, !canSave, true))))
    }
    return {
      inject: ['slots', 'configForms', 'locale', 'remote', 'remote.models'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, { zh, en }))
        const clock = connect(ctx)
        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: '@onlyfeng/dsh-task-clock', locale: ns, inject: () => ({ clock }),
        }, Page)))
      },
      __internals: { candidates, operations, connect, zh, en },
    }
  },
})
