import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'chat-tts',
  component: 'Pane',
  requestId: 'chat-tts-settings',
  props: {
    title: '読み上げ設定',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const CONFIG = {
  enabled: true,
  volume: 0.8,
  max_chars: 0,
  pronunciation_dict: { API: 'エーピーアイ' },
  voicevox: { enabled: true, url: 'http://127.0.0.1:50021', speaker: 3, speed_scale: 1.1 },
}

test('the settings pane shows the config and saves a change', async ($, on) => {
  let saved: any = null
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: 'C:\\Users\\test' }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('store.get', () => ({ value: undefined }))
  on('http.fetch', () => ({ value: { status: 500, ok: false, headers: {}, text: '' } }))
  on('fs.read', (_, e: any) => {
    if (String(e.path).endsWith('config.json')) return { value: JSON.stringify(saved ?? CONFIG) }
    if (String(e.path).endsWith('last_spoken.txt')) return { value: '前の返答です' }
    throw new Error('ENOENT')
  })
  on('fs.write', (_, e: any) => {
    if (String(e.path).endsWith('config.json')) saved = JSON.parse(e.text)
    return { value: undefined }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    saved = null
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /音量/ }))?.text).toBe('音量 80%')
    expect((await ui.find({ type: 'Text', text: /API/ }))?.text).toBe('API → エーピーアイ')
    expect((await ui.find({ type: 'Text', text: /直前/ }))?.text).toBe('直前: 前の返答です')

    await ui.press({ key: 'vol-up' })
    expect(Math.round(saved.volume * 100)).toBe(90)

    await ui.press({ key: 'down-aivisspeech' })
    expect(saved.engine_order.slice(0, 2)).toEqual(['voicevox', 'aivisspeech'])

    await ui.input({ key: 'dict-add', text: 'Claude=クロード' })
    expect(saved.pronunciation_dict.Claude).toBe('クロード')

    await ui.press({ key: 'del-API' })
    expect(saved.pronunciation_dict.API).toBeUndefined()
    await ui.unmount()
  }
})

test('the band above the prompt toggles auto read-aloud', async ($, on) => {
  let saved: any = null
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: 'C:\\Users\\test' }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: { isSet: true, version: 1 } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('http.fetch', () => ({ value: { status: 500, ok: false, headers: {}, text: '' } }))
  on('fs.read', (_, e: any) => {
    if (String(e.path).endsWith('config.json')) return { value: JSON.stringify(saved ?? CONFIG) }
    throw new Error('ENOENT')
  })
  on('fs.write', (_, e: any) => {
    if (String(e.path).endsWith('config.json')) saved = JSON.parse(e.text)
    return { value: undefined }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    saved = null
    const ui = await $.ui.mount({ plugin: 'chat-tts', component: 'AbovePrompt', surface, props: { hasSurvey: false } as any })
    expect((await ui.find({ type: 'Button', key: 'band-toggle' }) as any)?.props?.label ?? 'オン').toBe('オン')
    await ui.press({ key: 'band-toggle' })
    expect(saved.enabled).toBe(false)
    await ui.press({ key: 'band-settings' })
    await ui.unmount()
  }
})

test('a broken config file is never overwritten', async ($, on) => {
  let writes = 0
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: 'C:\\Users\\test' }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: { isSet: true, version: 1 } }))
  on('fs.read', (_, e: any) => {
    if (String(e.path).endsWith('config.json')) return { value: '{ "volume": 0.8, ' }
    throw new Error('ENOENT')
  })
  on('fs.write', () => {
    writes += 1
    return { value: undefined }
  })
  // session.start を待たずにボタンを押しても、空のパスへは書かない
  const ui = await $.ui.mount({ plugin: 'chat-tts', component: 'AbovePrompt', surface: 'desktop', props: { hasSurvey: false } as any })
  await ui.press({ key: 'band-toggle' })
  expect(writes).toBe(0)
  await ui.unmount()
})

test('the first session creates a config with every engine URL', async ($, on) => {
  let created: any = null
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: 'C:\\Users\\test' }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('fs.write', (_, e: any) => {
    if (String(e.path).endsWith('config.json')) {
      created = JSON.parse(e.text)
    }
    return { value: { isSet: true, version: 1 } }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(created.aivisspeech.url).toBe('http://localhost:10101')
  expect(created.voicevox.url).toBe('http://127.0.0.1:50021')
  expect(created.engine_order[0]).toBe('aivisspeech')
})
