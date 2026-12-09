# cloud-chat-tts

Claude Code の返答を、日本語の音声で自動的に読み上げるプラグイン（mod）です。
AivisSpeech や VOICEVOX などのローカル音声エンジンを使い、どれも動いていなければ edge-tts に切り替えます。

ターミナル、VS Code、Claude デスクトップアプリの Code タブのどれから Claude を使っても読み上げます。

## できること

- Claude の返答が終わると、自動で読み上げます（サブエージェントの返答は読みません）
- 読み上げる前に文章を整えます
  - コードブロックを読むかどうかを選べます
  - Markdown の記号や URL は読みません
  - 文字数の上限を決められます
- 読み方の辞書を登録できます（例：`Claude=クロード`）
- エンジンを順番に試し、動いていないものは飛ばします
  - 試す順番と、各エンジンを使うかどうかは設定画面で変えられます
- 設定画面（`/tts-settings`）で次のことができます
  - 音量
  - エンジンの順番、話者、話す速さ
  - 辞書
  - テスト再生
- 入力欄の上に、操作用の 1 行（オン/オフ・停止・もう一度・設定）を出します

## 対応している音声エンジン

| エンジン | 既定の URL |
| --- | --- |
| AivisSpeech | `http://localhost:10101` |
| VOICEVOX | `http://127.0.0.1:50021` |
| SHAREVOX | `http://127.0.0.1:50025` |
| COEIROINK | `http://127.0.0.1:50032` |
| Style-Bert-VITS2 | `http://127.0.0.1:5000` |
| edge-tts | （インターネット経由。Python パッケージ） |

AivisSpeech は IPv6（`::1`）だけで待ち受けることがあるため、既定の URL は `localhost` にしています。

## 必要なもの

- Windows（再生に `winsound` と MCI を使います）
- Python 3。`python` コマンドで起動できること
  - 読み上げはウィンドウを出さない `pythonw` で動きます
- 上の音声エンジンのうち、どれか 1 つ
  - edge-tts を使う場合は `pip install edge-tts`

## インストール

ターミナルで起動した Claude Code のプロンプトで、次を入力します。

```
/plugin install chat-tts --marketplace sukesan666/cloud-chat-tts
```

1. `Add marketplace?` と聞かれたら `y` を押します。
2. インストール先（スコープ）を選びます。全部のセッションで使うなら、一番上の user スコープのまま Enter を押します。

シェルからでもインストールできます。

```
claude plugin install chat-tts --marketplace sukesan666/cloud-chat-tts
```

Claude デスクトップアプリでは `/plugin` が使えません。代わりに次の手順で入れます。

1. 入力欄の横の「+」を押し、Plugins を開きます。
2. Add marketplace に `sukesan666/cloud-chat-tts` を入れます。
3. Add plugin を押します。

## コマンド

| コマンド | 内容 |
| --- | --- |
| `/tts` | 自動読み上げのオン/オフを切り替える（`/tts on`、`/tts off` も使えます） |
| `/tts-settings` | 設定画面を開く |
| `/tts-stop` | 読み上げ中の音声を止める |
| `/tts-replay` | 直前の返答をもう一度読む |
| `/tts-say 文章` | 渡した文章を読み上げる |

## 設定ファイル

設定は `~/.claude/tts/config.json`（Windows では `C:\Users\<ユーザー名>\.claude\tts\config.json`）にあります。
初めて起動したときに、既定値で作られます。
ふだんは `/tts-settings` で変えれば十分ですが、直接書き換えることもできます。

書き換えた結果、JSON として読めないファイルになったときは、プラグインは設定を上書きしません。
設定画面に注意を出すので、ファイルを直してください。

例：

```json
{
  "enabled": true,
  "volume": 1.0,
  "max_chars": 0,
  "engine_order": ["aivisspeech", "voicevox", "sharevox", "coeiroink", "style_bert_vits2", "edge-tts"],
  "pronunciation_dict": { "Claude": "クロード" },
  "voicevox": { "enabled": true, "url": "http://127.0.0.1:50021", "speaker": 3, "speed_scale": 1.0 }
}
```

`max_chars` を `0` にすると、文字数の上限がなくなります。

同じフォルダには、次のファイルもできます。

- `last_spoken.txt`：直前に読み上げた文章
- `tts.log`：エンジンが失敗したときの記録

## 注意

- 複数のセッションで同時に返答が終わると、新しい返答の読み上げが前の読み上げを止めます。
- Antigravity 版（antigravity-chat-tts）と仕様は同じですが、設定ファイルは別です。
  - Antigravity 版：`~/.gemini/config/tts/`
  - このプラグイン：`~/.claude/tts/`

## ファイル構成

```
.claude-plugin/plugin.json       プラグインの情報
.claude-plugin/marketplace.json  インストール用のマーケットプレイス定義
hooks/register.tsx               読み上げ・コマンド・設定画面・入力欄の上の 1 行
hooks/register.test.tsx          テスト（claude plugin test .）
scripts/speak.py                 音声エンジンを呼び出して再生する
types/index.d.ts                 状態の型定義
```
