# PLaMo Page Translator

[![CI](https://github.com/minetake01/plamo-page-translator/actions/workflows/ci.yml/badge.svg)](https://github.com/minetake01/plamo-page-translator/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

ローカルの PLaMo 3 Translate（OpenAI 互換）で Web ページを訳文のみに置き換える
Firefox（Zen）/ Chrome 拡張。MVP 実装。

リポジトリ: https://github.com/minetake01/plamo-page-translator

## 現在できること

- ページを開くと自動翻訳。サイト単位で「常に翻訳」「翻訳しない」を設定
  （「常に翻訳」は全体の自動翻訳がオフでも翻訳し、「翻訳しない」でも手動翻訳はできる）。
- `html lang` が翻訳先の言語のページは既定で翻訳しない。訳したいときはポップアップの
  「翻訳する」を押す（サイトルール「常に翻訳」なら自動で翻訳する）。
- 訳文のみ。原文は DOM に保持し、OFF で復元。
- インライン要素を Markdown（URL は `__PLAMO_A0__` などのプレースホルダ）に変換し、
  リンク・強調・コード・画像・br を壊さずに再構築。
- Markdown で表せない要素は型付きスロット `【n】` にフォールバック。
- `translate=no` / `.notranslate` / `<meta name="google" content="notranslate">` を尊重。
- `lang` が誤っていても、本文が日本語ならスキップ。
- 翻訳を有効にした日本語ページでは、英語ブロックなど他言語の部分だけを訳す。
- 非表示のパネルも、開いた時点で翻訳（class/style/hidden/aria-hidden の変化を監視）。
- `sidebar` などの chrome 名が付いたラッパーでも、ページ本文を抱えていれば翻訳。
- ボタン内のラベル・説明文も翻訳。
- 構造プロファイルを保存し、同じ構造のページでは Gemini を呼ばない。
- Gemini Decision 1 で言語判定・領域判定（任意。生成 LLM は使わない）。
- ページ上に全領域の枠を描画する領域エディタ。実線/破線で「翻訳する/しない」を見分け、
  クリックした要素・領域・各項目の同じ部分・表の列をその場で切り替える（Esc で終了）。
- PLaMo（PFML3）と OpenAI 互換（chat/completions）の 2 プロトコル。

## セットアップ

Node 24 以降と pnpm 11 を使う。

```powershell
pnpm install
pnpm types          # .wxt の型を生成（IDE / typecheck 用）
pnpm typecheck      # tsc --noEmit
pnpm build          # Firefox
pnpm build:chrome   # Chrome
pnpm test           # unit tests
pnpm test:e2e       # Chrome + real PLaMo + mock Gemini
```

- PLaMo の既定 endpoint は `http://127.0.0.1:45871/v1`（設定で変更可）。
  E2E では `PLAMO_ENDPOINT` で上書きできる。
- Gemini はオプション。設定画面で API キーを入れる。キーは `storage.local` のみ。
- Firefox/Zen は `about:debugging` で `.output/firefox-mv3/manifest.json` を一時読み込み。
- Chrome は `chrome://extensions` で `.output/chrome-mv3` を読み込み。
- `pnpm test:e2e` は Playwright の Chromium を使う。未導入なら
  `pnpm exec playwright-core install chromium` を 1 回実行する。
- ビルドは `scripts/wxt.ts`（WXT の API 呼び出し）経由。WXT 0.21 はワンショット後も
  ハンドルを残すため、スクリプトが明示的に終了する。

### Zen のスモーク

```powershell
node test/e2e/serve-fixtures.mjs 8123
# 別ターミナル
# geckodriver を .output/geckodriver/ に置くか GECKODRIVER を設定
python test/e2e/zen-smoke.py
```

- XPI は `web-ext build --source-dir .output/firefox-mv3 --artifacts-dir .output --overwrite-dest`。
- `python` には `selenium` が必要。

## 構成

```text
plamo-page-translator/
├─ src/
│  ├─ entrypoints/
│  │  ├─ background.ts    # 設定、翻訳、Gemini、プロファイル、スクショ
│  │  ├─ content.ts       # ゲート、スキャン、Markdown 再構築、領域エディタ
│  │  ├─ popup/           # 翻訳 ON/OFF、サイト別ルール、領域エディタ
│  │  └─ options/         # endpoint / protocol / Gemini / サイトルール設定
│  └─ lib/
│     ├─ markdown.ts      # Markdown 化・AST マッピング・復元
│     ├─ dom.ts           # 除外判定、ブロック抽出、領域ヒューリスティック
│     ├─ prompt.ts        # PFML3 / OpenAI messages
│     ├─ plamo.ts         # 翻訳 API
│     ├─ gemini.ts        # Decisions API
│     ├─ profile.ts       # スケルトン、類似度
│     └─ ...
├─ test/
│  ├─ fixtures/
│  └─ e2e/
│     ├─ smoke.mjs        # Chrome + mock Gemini
│     └─ zen-smoke.py     # Zen + Selenium
├─ scripts/wxt.ts         # WXT API を呼ぶビルド・型生成・ZIP
├─ docs/                  # 設計・テスト計画
└─ artifacts/
   ├─ gemini-region-test/ # 注釈付き画像（合成・実生成）
   └─ e2e/                # E2E スクショ（gitignore）
```

## 成果物

- `artifacts/gemini-region-test/actual-input.jpg` — 拡張が Gemini に送った全体画像
- `artifacts/gemini-region-test/translated-page.png` — 実際の訳文のみ表示
- `artifacts/gemini-region-test/annotated.png` — 番号付き合成サンプル

## 既知の制限

- ラテン文字の言語同士（英語と独語など）は、ブロック単位では区別しない
  （例: 英語ページ内の独語ブロックは翻訳されない）。
- 回転する見出し語やカルーセルなど、ページ JS が後から入れ替える語は訳されないことがある。
- Shadow DOM 内のテキストは翻訳しない（Reddit の投稿タイトルなど）。
- 原文を置換するため、サイト JS が `textContent` を読む場合は訳文が見える。
- 動的コンテンツは MutationObserver で再走査するが、再翻訳の競合は完全ではない。
- 領域エディタはトップフレームのみ。クロスオリジン iframe 内は各フレームの自動処理のみ。
- 領域エディタはブロック単位の領域を描く。インライン要素だけの領域は、それを含む列や
  ブロックの有効/無効として表示される。
- 全ページスクリーンショットはスクロール＋結合。固定要素は 2 枚目以降非表示。
- `labels_only`（タブ/ボタンのラベルだけ訳す）は現状 `skip` として扱う。
- Firefox/Zen は Selenium スモーク（`test/e2e/zen-smoke.py`）で確認。Chrome は Playwright で自動。
- Firefox の全ページスクショ取得は Chrome ほど検証していない。
- Gemini の生成 LLM は使わない。Decision のみ。

## License

- このリポジトリのコード: MIT（[LICENSE](LICENSE)）
- PLaMo 3 Translate のモデル重み: PLaMo Community License（このリポジトリには含まない）
