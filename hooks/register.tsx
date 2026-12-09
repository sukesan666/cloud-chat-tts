import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, Register } from 'claude-code'

import type { Choice, EngineStatus, Engines, SbvModel } from '../types'

// Claude の返答を、Antigravity 版 chat-tts と同じ仕様で読み上げる mod。
// 整形は hook.py の clean_for_tts、設定ペインは server.mjs + ui/ の設定画面を移植。
// 再生は同梱の scripts/speak.py（設定は ~/.claude/tts/config.json、Antigravity 版とは別）。

type Json = Record<string, any>

type Env = { python: string; home: string; ready?: Promise<void>; saving?: Promise<void> }

const PANE = 'chat-tts-settings'

const ALL_ENGINES = ['aivisspeech', 'voicevox', 'sharevox', 'coeiroink', 'style_bert_vits2', 'edge-tts']

const ENGINE_LABELS: Record<string, string> = {
  aivisspeech: 'AivisSpeech',
  voicevox: 'VOICEVOX',
  sharevox: 'SHAREVOX',
  coeiroink: 'COEIROINK',
  style_bert_vits2: 'Style-Bert-VITS2',
  'edge-tts': 'edge-tts',
}

const DEFAULT_URLS: Record<string, string> = {
  aivisspeech: 'http://localhost:10101',
  voicevox: 'http://127.0.0.1:50021',
  sharevox: 'http://127.0.0.1:50025',
  coeiroink: 'http://127.0.0.1:50032',
  style_bert_vits2: 'http://127.0.0.1:5000',
}

const EDGE_VOICES: Choice[] = [
  { value: 'ja-JP-NanamiNeural', label: 'Nanami（女性・標準）' },
  { value: 'ja-JP-KeitaNeural', label: 'Keita（男性・標準）' },
  { value: 'en-US-AvaNeural', label: 'Ava（英語・女性）' },
  { value: 'en-US-AndrewNeural', label: 'Andrew（英語・男性）' },
]

const SPEEDS = ['0.8', '0.9', '1', '1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.8', '2']

const TEST_TEXT = 'テストです。チャット読み上げの設定が正常に動作しています。'

const engines = atom({ plugin: 'chat-tts', key: 'engines' } as const, {}, { shape: 'engines-1' })
const notice = atom({ plugin: 'chat-tts', key: 'notice' } as const, '')
const dictDraft = atom({ plugin: 'chat-tts', key: 'dictDraft' } as const, '')

// ---------- 読み上げ用の整形（hook.py の clean_for_tts と同じ） ----------

const ENDINGS = ['。', '！', '？', '!', '?']

export function cleanForTts(input: string, config: Json): string {
  const skipCode = config.skip_code_blocks ?? true
  const maxChars = Number(config.max_chars ?? 200)
  const suffix: string = config.truncate_suffix ?? ''
  let text = input

  if (skipCode) {
    text = text.replace(/```[\s\S]*?```/g, '')
    text = text.replace(/```[\s\S]*$/, '')
  }
  text = text.replace(/<[^>]+>/g, '')
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  text = text.replace(/(?:https?|file):\/\/\S+/g, '')
  text = text.replace(/`([^`]+)`/g, (_m, g1: string) => {
    const inner = g1.trim()
    if (skipCode && (inner.length > 25 || inner.includes('\\') || inner.includes('/'))) return ''
    return inner
  })

  const lines: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim()
    if (!line) continue
    if (/^[-*_=\s|:]+$/.test(line)) continue
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>+\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replaceAll('|', ' ')
      .replace(/[*_~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (line) lines.push(line)
  }

  let result = lines.map(l => (l.endsWith('。') ? l.slice(0, -1) : l)).join('。')
  result = result.replace(/([。！？!?])\s*[。]+/g, '$1').replace(/\s+/g, ' ').trim()
  if (!result) return ''

  if (maxChars > 0 && result.length > maxChars) {
    const head = result.slice(0, maxChars)
    const cut = Math.max(...ENDINGS.map(s => head.lastIndexOf(s)))
    result = cut >= Math.floor(maxChars * 0.35) ? head.slice(0, cut + 1) : head.replace(/[、,・ ]+$/, '')
    if (suffix) {
      result =
        /[。！？]$/.test(result) && suffix.startsWith('。') ? result + suffix.slice(1) : result + suffix
    }
  }
  return result
}

// ---------- 設定ファイル ----------

function sectionKey(engine: string): string {
  return engine === 'edge-tts' ? 'edge_tts' : engine
}

function normalizeOrder(order: unknown): string[] {
  const list = Array.isArray(order) ? order.map(String) : []
  const out = list.filter((e, i) => ALL_ENGINES.includes(e) && list.indexOf(e) === i)
  for (const e of ALL_ENGINES) if (!out.includes(e)) out.push(e)
  return out
}

// session.start より先に描画やボタンが動いても、ホームフォルダが決まるまで待つ
function ensureEnv($: Engine, env: Env): Promise<void> {
  env.ready ??= (async () => {
    env.home = ((await $.env.get('USERPROFILE')) ?? '').replace(/[\\/]+$/, '')
    // Antigravity 版と同じく PATH の python を使い、窓を出さない pythonw に替える
    try {
      const found = await $.process.run(['python', '-c', 'import sys;print(sys.executable)'], { timeoutMs: 10000 })
      const exe = found.stdout.trim()
      if (found.exitCode === 0 && exe) env.python = exe.replace(/python\.exe$/i, 'pythonw.exe')
    } catch {
      // pythonw のまま
    }
  })()
  return env.ready
}

// 読めた設定と、ファイルが壊れているかどうか（壊れていたら上書きしない）
async function readConfigFile($: Engine, env: Env): Promise<{ cfg: Json; isBroken: boolean }> {
  await ensureEnv($, env)
  if (!env.home) return { cfg: {}, isBroken: true }
  let raw: string
  try {
    raw = await $.fs.read(`${env.home}/.claude/tts/config.json`)
  } catch {
    return { cfg: {}, isBroken: false } // まだ無い
  }
  try {
    const parsed = JSON.parse(raw.replace(/^﻿/, ''))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { cfg: parsed as Json, isBroken: false }
      : { cfg: {}, isBroken: true }
  } catch {
    return { cfg: {}, isBroken: true }
  }
}

async function loadConfig($: Engine, env: Env): Promise<Json> {
  const { cfg } = await readConfigFile($, env)
  return fillConfig(cfg)
}

function fillConfig(cfg: Json): Json {
  cfg.engine_order = normalizeOrder(cfg.engine_order)
  if (typeof cfg.volume !== 'number') cfg.volume = 1.0
  if (!cfg.pronunciation_dict || typeof cfg.pronunciation_dict !== 'object') cfg.pronunciation_dict = {}
  for (const e of ALL_ENGINES) {
    const k = sectionKey(e)
    cfg[k] = { enabled: true, ...(DEFAULT_URLS[e] ? { url: DEFAULT_URLS[e] } : {}), ...(cfg[k] ?? {}) }
  }
  return cfg
}

// 保存を直列化する: 連打や同時操作で「読む→変える→書く」が競合すると、
// 先の変更が後の書き込みで消えてしまうため、前の保存が終わってから次を始める
function saveConfig($: Engine, env: Env, change: (cfg: Json) => void, message?: string): Promise<void> {
  const task = (env.saving ?? Promise.resolve()).then(() => doSaveConfig($, env, change, message))
  env.saving = task.catch(() => undefined)
  return task
}

async function doSaveConfig($: Engine, env: Env, change: (cfg: Json) => void, message?: string): Promise<void> {
  const read = await readConfigFile($, env)
  if (read.isBroken) {
    await update($, notice, () => '設定ファイル（~/.claude/tts/config.json）が読めないため、保存しませんでした。')
    return
  }
  const cfg = fillConfig(read.cfg)
  change(cfg)
  await $.fs.write(`${env.home}/.claude/tts/config.json`, JSON.stringify(cfg, null, 2) + '\n')
  await update($, notice, () => message ?? '保存しました。')
}

// 初めて入れたときは設定ファイルが無く、speak.py が各エンジンの URL を知らないので既定値で作る
async function createConfigIfMissing($: Engine, env: Env): Promise<void> {
  await ensureEnv($, env)
  if (!env.home) return
  const dir = `${env.home}/.claude/tts`
  try {
    await $.fs.read(`${dir}/config.json`)
    return
  } catch {
    // 無いので作る
  }
  await $.process
    .run([env.python, '-c', 'import os,sys;os.makedirs(sys.argv[1],exist_ok=True)', dir], { timeoutMs: 10000 })
    .catch(() => undefined)
  await $.fs
    .write(`${dir}/config.json`, JSON.stringify(fillConfig({}), null, 2) + '\n', { ifVersion: 0 })
    .catch(() => undefined)
}

// ---------- 再生 ----------

async function runSpeak($: Engine, env: Env, arg: string, stdin?: string): Promise<unknown> {
  await ensureEnv($, env)
  return $.process
    .run([env.python, `${$.plugin.root}/scripts/speak.py`, arg], { stdin, timeoutMs: 600000 })
    .catch(() => undefined)
}

async function speakText($: Engine, env: Env, text: string, remember: boolean): Promise<void> {
  await ensureEnv($, env)
  if (remember && env.home) {
    await $.fs.write(`${env.home}/.claude/tts/last_spoken.txt`, text).catch(() => undefined)
  }
  void runSpeak($, env, '-', text)
}

async function readLastSpoken($: Engine, env: Env): Promise<string> {
  await ensureEnv($, env)
  if (!env.home) return ''
  try {
    return (await $.fs.read(`${env.home}/.claude/tts/last_spoken.txt`)).trim()
  } catch {
    return ''
  }
}

// ---------- エンジンの状態確認（server.mjs の probe と同じ） ----------

async function fetchJson($: Engine, url: string): Promise<any> {
  try {
    const res = await $.http.fetch(url, { timeoutMs: 1500 })
    return res.ok ? JSON.parse(res.text) : null
  } catch {
    return null
  }
}

async function probeEngine($: Engine, engine: string, cfg: Json): Promise<EngineStatus> {
  const empty: EngineStatus = { running: false, choices: [], models: [] }
  if (engine === 'edge-tts') return { running: true, choices: EDGE_VOICES, models: [] }
  const base = String(cfg[sectionKey(engine)]?.url ?? '').replace(/\/+$/, '')
  if (!base) return empty

  if (engine === 'coeiroink') {
    const data = await fetchJson($, `${base}/v1/speakers`)
    if (!Array.isArray(data)) return empty
    const choices: Choice[] = []
    for (const sp of data) {
      if (!sp?.speakerUuid) continue
      for (const st of sp.styles ?? []) {
        const name = sp.speakerName ?? 'Unknown'
        choices.push({
          value: `${sp.speakerUuid}:${st.styleId ?? 0}`,
          label: st.styleName ? `${name}（${st.styleName}）` : name,
        })
      }
    }
    return { running: true, choices, models: [] }
  }

  if (engine === 'style_bert_vits2') {
    const data = await fetchJson($, `${base}/models/info`)
    if (!data || typeof data !== 'object') return empty
    const models: SbvModel[] = []
    for (const [idStr, info] of Object.entries<any>(data)) {
      const id = Number(idStr)
      if (!Number.isFinite(id) || !info) continue
      const speakers = Object.entries<any>(info.id2spk ?? {}).map(([sid, name]) => ({
        value: String(sid),
        label: String(name),
      }))
      const file = info.model_path ? String(info.model_path).split(/[\\/]/).pop() : ''
      models.push({
        id,
        label: `[${id}] ${file || speakers[0]?.label || `Model ${id}`}`,
        speakers,
        styles: Object.keys(info.style2id ?? { Neutral: 0 }),
      })
    }
    return { running: true, choices: [], models }
  }

  const data = await fetchJson($, `${base}/speakers`)
  if (!Array.isArray(data)) return empty
  const choices: Choice[] = []
  for (const sp of data) {
    for (const st of sp?.styles ?? []) {
      const name = sp.name ?? 'Unknown'
      choices.push({ value: String(st.id), label: st.name ? `${name}（${st.name}）` : name })
    }
  }
  return { running: true, choices, models: [] }
}

async function refreshEngines($: Engine, env: Env): Promise<void> {
  const cfg = await loadConfig($, env)
  const results = await Promise.all(ALL_ENGINES.map(e => probeEngine($, e, cfg)))
  const next: Engines = {}
  ALL_ENGINES.forEach((e, i) => (next[e] = results[i]!))
  await update($, engines, () => next)
}

// ---------- 設定ペインの 1 エンジン分 ----------

function speakerSelect(engine: string, sec: Json, st: EngineStatus | undefined): { value: string; options: Choice[] } {
  if (engine === 'edge-tts') return { value: String(sec.voice ?? 'ja-JP-NanamiNeural'), options: EDGE_VOICES }
  if (engine === 'coeiroink') {
    const value = sec.speaker_uuid ? `${sec.speaker_uuid}:${sec.style_id ?? 0}` : ''
    return { value, options: [{ value: '', label: '自動（先頭の話者）' }, ...(st?.choices ?? [])] }
  }
  const value = sec.speaker === null || sec.speaker === undefined ? '' : String(sec.speaker)
  const options = [{ value: '', label: '自動（先頭の話者）' }, ...(st?.choices ?? [])]
  if (value && !options.some(o => o.value === value)) options.push({ value, label: `ID ${value}` })
  return { value, options }
}

export const register: Register = on => {
  const env: Env = { python: 'pythonw', home: '' }

  on('session.start', async ($, e, next) => {
    env.ready = undefined
    await ensureEnv($, env)
    await createConfigIfMissing($, env)
    await $.command.register({ name: 'tts', description: '読み上げのオン/オフを切り替える（/tts on | off）' })
    await $.command.register({ name: 'tts-settings', description: '読み上げの設定ペインを開く' })
    await $.command.register({ name: 'tts-stop', description: '読み上げ中の音声を止める' })
    await $.command.register({ name: 'tts-replay', description: '直前に読み上げた返答をもう一度読む' })
    await $.command.register({ name: 'tts-say', description: '渡した文を読み上げる（/tts-say こんにちは）' })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined || e.reason !== 'answer') return done
    if ((await $.store.get('muted')) === true) return done
    const config = await loadConfig($, env)
    if (config.enabled === false || Number(config.volume) <= 0) return done
    const text = cleanForTts(done.text ?? '', config)
    if (text) await speakText($, env, text, true)
    return done
  })

  on('command.run', { command: 'tts-stop' }, async $ => {
    await runSpeak($, env, '--stop')
    return { text: '読み上げを止めました。' }
  })

  on('command.run', { command: 'tts-replay' }, async $ => {
    const last = await readLastSpoken($, env)
    if (!last) return { text: 'まだ読み上げた返答がありません。' }
    await speakText($, env, last, false)
    return { text: `もう一度読み上げます: ${last}` }
  })

  on('command.run', { command: 'tts-say' }, async ($, e) => {
    const config = await loadConfig($, env)
    const text = cleanForTts(e.args, { ...config, max_chars: 0 })
    if (!text) return { text: '読み上げる文を /tts-say のあとに書いてください。' }
    await speakText($, env, text, false)
    return { text: `読み上げ: ${text}` }
  })

  on('command.run', { command: 'tts' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const muted = (await $.store.get('muted')) === true
    const mute = arg === 'on' ? false : arg === 'off' ? true : !muted
    await $.store.set('muted', mute)
    const text = mute ? '読み上げをオフにしました。' : '読み上げをオンにしました。'
    await update($, notice, () => text)
    return { text }
  })

  on('command.run', { command: 'tts-settings' }, async $ => {
    const opened = await $.ui.open({ id: PANE, title: '読み上げ設定' })
    void refreshEngines($, env)
    return { text: opened.isPlaced ? '読み上げ設定を開きました。' : 'この画面ではペインを表示できません。' }
  })

  // 入力欄の上の 1 行: 自動読み上げのオン/オフ・停止・もう一度・設定
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    await read($, notice) // 設定が変わったら描き直す
    const cfg = await loadConfig($, env)
    const muted = (await $.store.get('muted')) === true
    const enabled = cfg.enabled !== false && !muted

    return (
      <Box flexDirection="row" gap={1} alignItems="center">
        <Text dimColor>読み上げ</Text>
        <Button
          key="band-toggle"
          plain
          label={enabled ? 'オン' : 'オフ'}
          dimColor={!enabled}
          onPress={async () => {
            await $.store.set('muted', false)
            await saveConfig($, env, c => (c.enabled = !enabled), enabled ? '自動読み上げをオフにしました。' : '自動読み上げをオンにしました。')
          }}
        />
        <Button key="band-stop" plain label="停止" onPress={() => runSpeak($, env, '--stop')} />
        <Button
          key="band-replay"
          plain
          label="もう一度"
          onPress={async () => {
            const last = await readLastSpoken($, env)
            if (last) await speakText($, env, last, false)
          }}
        />
        <Button
          key="band-settings"
          plain
          label="設定"
          onPress={async () => {
            await $.ui.open({ id: PANE, title: '読み上げ設定' })
            await refreshEngines($, env)
          }}
        />
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Select } = $.ui.resolve(e)
    const cfg = await loadConfig($, env)
    const status = await read($, engines)
    const msg = await read($, notice)
    const draft = await read($, dictDraft)
    const muted = (await $.store.get('muted')) === true
    const last = await readLastSpoken($, env)
    const enabled = cfg.enabled !== false && !muted
    const vol = Math.round(Number(cfg.volume) * 100)
    const order: string[] = cfg.engine_order
    const dict = Object.entries<string>(cfg.pronunciation_dict)

    const setVolume = (pct: number) =>
      saveConfig($, env, c => (c.volume = Math.max(0, Math.min(150, pct)) / 100), `音量 ${Math.max(0, Math.min(150, pct))}%`)

    const move = (engine: string, delta: number) =>
      saveConfig($, env, c => {
        const list: string[] = [...c.engine_order]
        const i = list.indexOf(engine)
        const j = i + delta
        if (i < 0 || j < 0 || j >= list.length) return
        ;[list[i], list[j]] = [list[j]!, list[i]!]
        c.engine_order = list
      }, '順番を変えました。')

    return (
      <Box flexDirection="column" gap={1} padding={1}>
        <Box flexDirection="column">
          <Text weight="bold">再生</Text>
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            <Button
              key="toggle"
              variant="primary"
              label={enabled ? '自動読み上げ: オン' : '自動読み上げ: オフ'}
              onPress={async () => {
                await $.store.set('muted', false)
                await saveConfig($, env, c => (c.enabled = !enabled), enabled ? '自動読み上げをオフにしました。' : '自動読み上げをオンにしました。')
              }}
            />
            <Button key="test" label="テスト再生" onPress={() => speakText($, env, TEST_TEXT, false)} />
            <Button
              key="replay"
              label="直前の返答"
              onPress={async () => {
                if (last) await speakText($, env, last, false)
                else await update($, notice, () => 'まだ読み上げた返答がありません。')
              }}
            />
            <Button key="stop" label="停止" onPress={() => runSpeak($, env, '--stop')} />
          </Box>
          <Box flexDirection="row" gap={1} alignItems="center">
            <Text>音量 {vol}%</Text>
            <Button key="vol-down" label="−10" onPress={() => setVolume(vol - 10)} />
            <Button key="vol-up" label="＋10" onPress={() => setVolume(vol + 10)} />
          </Box>
          {last !== '' && (
            <Text dimColor wrap="truncate-end">
              直前: {last}
            </Text>
          )}
        </Box>

        <Box flexDirection="column">
          <Text weight="bold">読み上げフィルタ</Text>
          <Box flexDirection="row" gap={1} alignItems="center">
            <Button
              key="skip-code"
              label={cfg.skip_code_blocks === false ? 'コードブロックも読む' : 'コードブロックを読まない'}
              onPress={() => saveConfig($, env, c => (c.skip_code_blocks = c.skip_code_blocks === false))}
            />
          </Box>
          <Input
            key="max-chars"
            label="最大文字数（0 で全部読む）"
            value={String(cfg.max_chars ?? 200)}
            submitLabel="保存"
            onSubmit={value => {
              const n = Math.round(Number(value))
              if (!Number.isFinite(n) || n < 0) return void update($, notice, () => '0 以上の数を入れてください。')
              void saveConfig($, env, c => (c.max_chars = Math.min(5000, n)), `最大文字数を ${n} にしました。`)
            }}
          />
        </Box>

        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" gap={1} alignItems="center">
            <Text weight="bold">エンジン（上から順に試します）</Text>
            <Button key="refresh" label="状態を更新" onPress={() => refreshEngines($, env)} />
          </Box>
          {order.map((engine, idx) => {
            const sec: Json = cfg[sectionKey(engine)] ?? {}
            const st = status[engine]
            const isOn = sec.enabled !== false
            const sel = speakerSelect(engine, sec, st)
            const state = st === undefined ? '確認中' : st.running ? '● 起動中' : '○ 停止'
            const models = st?.models ?? []
            const model = models.find(m => m.id === Number(sec.model_id ?? 0))
            return (
              <Box key={`eng-${engine}`} flexDirection="column" borderStyle="round" paddingX={1}>
                <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
                  <Text weight="bold">
                    {idx + 1}. {ENGINE_LABELS[engine]}
                  </Text>
                  <Text color={st?.running ? 'green' : undefined} dimColor={!st?.running}>
                    {state}
                  </Text>
                  <Button
                    key={`on-${engine}`}
                    label={isOn ? '有効' : '無効'}
                    dimColor={!isOn}
                    onPress={() => saveConfig($, env, c => (c[sectionKey(engine)].enabled = !isOn), `${ENGINE_LABELS[engine]} を${isOn ? '無効' : '有効'}にしました。`)}
                  />
                  <Button key={`up-${engine}`} label="↑" onPress={() => move(engine, -1)} />
                  <Button key={`down-${engine}`} label="↓" onPress={() => move(engine, 1)} />
                </Box>
                {engine !== 'style_bert_vits2' && (
                  <Select
                    key={`spk-${engine}`}
                    label={engine === 'edge-tts' ? '声' : '話者'}
                    value={sel.value}
                    options={sel.options}
                    onSelect={value =>
                      void saveConfig($, env, c => {
                        const s = c[sectionKey(engine)]
                        if (engine === 'edge-tts') s.voice = value
                        else if (engine === 'coeiroink') {
                          const [uuid, style] = value.split(':')
                          s.speaker_uuid = uuid || null
                          s.style_id = Number(style ?? 0)
                        } else s.speaker = value === '' ? null : Number(value)
                      }, '話者を変えました。')
                    }
                  />
                )}
                {engine === 'style_bert_vits2' && models.length > 0 && (
                  <Box flexDirection="column">
                    <Select
                      key="sbv-model"
                      label="モデル"
                      value={String(sec.model_id ?? 0)}
                      options={models.map(m => ({ value: String(m.id), label: m.label }))}
                      onSelect={value =>
                        void saveConfig($, env, c => {
                          c.style_bert_vits2.model_id = Number(value)
                          c.style_bert_vits2.speaker_id = 0
                          c.style_bert_vits2.style = 'Neutral'
                        }, 'モデルを変えました。')
                      }
                    />
                    {model && (
                      <Select
                        key="sbv-speaker"
                        label="話者"
                        value={String(sec.speaker_id ?? 0)}
                        options={model.speakers.length ? model.speakers : [{ value: '0', label: '0' }]}
                        onSelect={value => void saveConfig($, env, c => (c.style_bert_vits2.speaker_id = Number(value)), '話者を変えました。')}
                      />
                    )}
                    {model && (
                      <Select
                        key="sbv-style"
                        label="スタイル"
                        value={String(sec.style ?? 'Neutral')}
                        options={model.styles.map(s => ({ value: s, label: s }))}
                        onSelect={value => void saveConfig($, env, c => (c.style_bert_vits2.style = value), 'スタイルを変えました。')}
                      />
                    )}
                  </Box>
                )}
                {engine === 'edge-tts' ? (
                  <Select
                    key="edge-rate"
                    label="速さ"
                    value={String(sec.rate ?? '+10%')}
                    options={['-20%', '-10%', '+0%', '+10%', '+20%', '+30%', '+50%'].map(r => ({ value: r, label: r }))}
                    onSelect={value => void saveConfig($, env, c => (c.edge_tts.rate = value), '速さを変えました。')}
                  />
                ) : (
                  <Select
                    key={`speed-${engine}`}
                    label="速さ"
                    value={String(Number(sec.speed_scale ?? 1))}
                    options={(SPEEDS.includes(String(Number(sec.speed_scale ?? 1))) ? SPEEDS : [...SPEEDS, String(Number(sec.speed_scale))]).map(s => ({ value: s, label: `${s} 倍` }))}
                    onSelect={value => void saveConfig($, env, c => (c[sectionKey(engine)].speed_scale = Number(value)), '速さを変えました。')}
                  />
                )}
              </Box>
            )
          })}
        </Box>

        <Box flexDirection="column">
          <Text weight="bold">読み上げ辞書</Text>
          {dict.length === 0 && <Text dimColor>まだありません。</Text>}
          {dict.map(([src, dst]) => (
            <Box key={`dict-${src}`} flexDirection="row" gap={1} alignItems="center">
              <Text>
                {src} → {dst}
              </Text>
              <Button
                key={`del-${src}`}
                label="削除"
                onPress={() => saveConfig($, env, c => delete c.pronunciation_dict[src], `「${src}」を辞書から消しました。`)}
              />
            </Box>
          ))}
          <Input
            key="dict-add"
            label="追加（単語=読み）"
            placeholder="Claude=クロード"
            value={draft}
            submitLabel="追加"
            onInput={value => void update($, dictDraft, () => value)}
            onSubmit={value => {
              const at = value.indexOf('=')
              const src = at > 0 ? value.slice(0, at).trim() : ''
              const dst = at > 0 ? value.slice(at + 1).trim() : ''
              if (!src || !dst) return void update($, notice, () => '「単語=読み」の形で入れてください。')
              void saveConfig($, env, c => (c.pronunciation_dict[src] = dst), `「${src}」を「${dst}」と読みます。`).then(() =>
                update($, dictDraft, () => ''),
              )
            }}
          />
        </Box>

        {msg !== '' && <Text dimColor>{msg}</Text>}
      </Box>
    )
  })
}
