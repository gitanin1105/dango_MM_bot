# Dango Adaptive Market Making Bot

**Dango Exchange BTC-PERP (DFBA)** 向けのオープンソースプロジェクトです。
自動でスプレッドや注文サイズを最適化し、Dango特有の取引環境（バッチ清算・薄板など）に適合したマーケットメイク（流動性提供）を行います。

> **🌟 Please support this project!**
> このBotを無料で公開・メンテナンスしていくため、もしよろしければ以下の紹介リンクから Dango Exchange のアカウントを作成（またはウォレット連携）していただけると嬉しいです！
> 👉 https://dango.exchange?ref=7581

## ⚠️ 重要: 現在の稼働可否

| 項目 | 状態 |
|:--|:--|
| ロジック層(スプレッド計算・サイズ決定・トレンド/トキシック) | ✅ 完成・テスト済み |
| Binance 価格購読 | ✅ 動作 |
| **Dango への発注** | 🔌 **SDK 取得後 BOT稼働可能**(下記参照) |

### なぜ DRY-RUN（発注なし） が既定なのか

DangoLiveClient を実装し、SDK 連携は完了していますが、以下の理由から **DRY-RUN を既定モード** としています:

- `@left-curve/dango` SDK は **npm 未公開** (monorepo の workspace のみ)。`pnpm install` だけでは取得できず、別途 monorepo を clone してビルドする必要があります。
- 同 SDK のライセンスは `package.json` で "TBD"、monorepo 全体は "All rights reserved" となっています。**商用利用は要書面確認**。
- BOT稼働モードでいきなり実発注すると操作ミスで損失リスクが大きいため。

`DANGO_LIVE_MODE=1` を明示的に設定したときのみ BOTが実稼働する設計です。SDK 不在時は親切なエラーメッセージで取得手順を案内します。

---

## 🚀 導入手順・セットアップ（初心者向けガイド）

本Botを動かすまでの手順を5つのステップで解説します。ターミナル（コマンドプロンプトやMacのターミナル）を開いて、順番にコマンドをコピー＆ペーストして進めてください。

### Step 1. このBotのコードをダウンロード（Clone）する
まず、このBotのプログラム一式をご自身のPCにダウンロードします。
```bash
git clone https://github.com/YOUR_GITHUB_USERNAME/dango_MM.git
```
※ `YOUR_GITHUB_USERNAME/dango_MM` の部分は、公開された実際のリポジトリURLに読み替えてください。

### Step 2. Dango公式SDKの導入・ビルド (必須)
Dangoに実発注を行うためには、公式が提供している専用ツール（SDK）が必要です。
**先ほどダウンロードしたBotのフォルダと同じ場所（同じ階層）**で以下のコマンドを実行し、SDKをダウンロードして組み立て（ビルド）します。

```bash
# 1. 公式SDKをダウンロードしてフォルダに移動
git clone https://github.com/left-curve/left-curve.git ../left-curve
cd ../left-curve

# 2. パッケージのインストールとビルド（※数分かかる場合があります。メモリ8GB以上推奨）
pnpm install
NODE_OPTIONS='--max-old-space-size=8192' pnpm build:sdk
```

### Step 3. Bot本体のセットアップ
SDKの準備ができたら、Bot側のフォルダに戻り、SDKとBotを連結させます。

```bash
# 1. Botのフォルダに戻る (※フォルダ名が違う場合はご自身のフォルダ名に合わせてください)
cd ../dango_MM

# 2. 依存パッケージのインストール（SDKの連結もここで行われます）
pnpm install
```

### Step 4. あなたの秘密鍵のセットアップ（環境変数の設定）
Botがあなたのアカウントで自動取引できるように、秘密鍵や設定を入力します。

```bash
# 1. 設定ファイルのひな形（.env.example）をコピーして、本番用ファイル（.env）を作成
cp .env.example .env
```

作成された `.env` ファイルをテキストエディタ（メモ帳やVSCodeなど）で開き、以下の部分をご自身のものに書き換えて保存してください。

```env
# 1 を設定すると実際の資金を使って取引を開始します
DANGO_LIVE_MODE=1

# Dango UI（設定画面）からエクスポートしたあなたの秘密鍵とアドレスを入力してください
DANGO_PRIVATE_KEY=<ここにご自身の秘密鍵を貼り付ける>
DANGO_SENDER_ADDRESS=<ここにご自身のアドレスを貼り付ける>
```

### Step 5. 起動と動作確認
すべての準備が完了しました！以下のコマンドでBotを起動します。

```bash
# 念のため、まずはテストを実行してエラーが出ないか確認します
pnpm test

# 問題なければBotを起動します！
pnpm run mm:btc
```
**【Botの止め方】**
強制停止する場合は、ターミナルで `Ctrl+C` を押すか、タスクマネージャーから `node.exe` を終了してください。

> ⚠️ **ライセンスに関する注意事項**: `@left-curve/dango` パッケージのライセンスは現状 "TBD" となっています。運用および商用利用前に Left Curve 社への確認を推奨します。

---

## 📁 ファイル構成

```
src/
├── cli/mm.ts                # エントリーポイント(DRY-RUN/BOT稼働 切替)
├── bots/mm/
│   ├── config.ts            # 設定 (DangoMmConfig)
│   ├── market-runner.ts     # 中核ロジック
│   └── dynamic-sizing.ts    # 動的サイズ + 手数料シミュ
├── sdk/dango-adapter.ts     # SDK抽象化層(BOT稼働 未実装で起動時例外)
├── pricing/
│   ├── binance.ts           # Binance bookTicker WS
│   └── indicators.ts        # ATR / EMA
└── utils/logger.ts          # ロガー + ボリュームCSV記録
tests/
├── dynamic-sizing.test.ts   # 動的サイズ計算の検証
└── adapter.test.ts          # キャッシュキー一貫性 + dryRun 動作
```

## 🛑 安全な停止

`Ctrl+C` で graceful shutdown を行います。デフォルト設定(`config.shutdown.closePositions: false`)では、**ポジションは自動クローズされません**。手動で板を見ながらクローズしてください。

ハードストップ(`stopLossUsd` 到達)時は、ロジック側で全注文キャンセル → リソース解放 → 終了コード 1 となります。

## 📖 ドキュメント

- `CLAUDE.md` : AI開発者向けガイドライン
- `仕様・設定.md` : ボット仕様の詳細
- `修正履歴.md` : 変更履歴
