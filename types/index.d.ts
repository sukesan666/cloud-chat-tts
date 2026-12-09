export type Choice = { value: string; label: string }

export type SbvModel = { id: number; label: string; speakers: Choice[]; styles: string[] }

export type EngineStatus = {
  running: boolean
  // AivisSpeech / VOICEVOX / SHAREVOX: 話者 id、COEIROINK: "uuid:styleId"、edge-tts: 声の名前
  choices: Choice[]
  // Style-Bert-VITS2 のモデル一覧
  models: SbvModel[]
}

export type Engines = Record<string, EngineStatus>

declare module 'claude-code' {
  interface PluginState {
    'chat-tts': {
      engines: Shaped<Engines>
      notice: string
      dictDraft: string
    }
  }
}
