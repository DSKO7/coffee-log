# コーヒー抽出記録アプリ（v1.2.3）

仕様書「Apps Spec.md」v0.2 に基づく、iPhone の Chrome で使う自分専用の PWA です。
ビルド不要・外部ライブラリなし（HTML / CSS / JavaScript のみ）。

## ファイル構成

| ファイル | 役割 |
|---|---|
| `index.html` | 画面の土台（ヘッダー・下部タブ） |
| `app.js` | アプリ本体（画面・IndexedDB 保存・JSON書き出し/読み込み） |
| `style.css` | 見た目 |
| `sw.js` | Service Worker（オフライン起動用キャッシュ） |
| `manifest.webmanifest` | ホーム画面追加用の設定（名前「抽出記録」・アイコン） |
| `icons/` | アプリアイコン（192 / 512 / iPhone用 180） |

## 起動方法

### Mac で試す
```
cd "/Users/daisuke/Documents/Coffee Log Apps/app"
python3 -m http.server 8000
```
Chrome で http://localhost:8000 を開く（`index.html` を直接ダブルクリックで開くとオフライン機能が動きません）。

### iPhone で使う
1. このフォルダを HTTPS のサイトに置く（例: GitHub Pages。公開場所は未決事項）。
2. iPhone の Chrome でそのURLを開き、共有メニュー →「ホーム画面に追加」。
3. 以後はホーム画面の「抽出記録」アイコンから開く（タブ版とはデータが別）。

## 画面
- **記録**: 月ごとにまとめた一覧（最新の月が開いた状態。器具で絞り込み）→ 詳細 → 編集・削除・「同じ条件で記録」。右下＋で新規。
  抽出時間は数字だけで入力できる（330 → 3:30、45 → 0:45。3:30 / 3.30 も可）。
- **豆**: 一覧（カード左に色ラベル）・登録・編集。項目は銘柄・産地・精製所・標高・精製方法・品種・焙煎度・焙煎日・購入店・パッケージの色。
  産地・精製方法・品種・購入店は自由入力＋「候補」（過去の入力）から選択。
  色はカメラ（中央の枠の色を読み取る）／写真から（タップした場所）／色見本／色コード入力のどれでも設定できる。写真は保存しない。
- **レシピ**: 器具ごとの一覧・詳細・登録・上書き保存・別レシピとして保存。器具は自由入力＋「候補」（既定3種＋使ったことのある器具）。
- **データ**: JSON書き出し（共有シート→「ファイルに保存」）・JSON読み込み（全置き換え。v1.0系で書き出したファイルも読める）。

- **リスト共通**: 記録・豆・レシピのカードを右から左になぞると「削除」が出る。削除後5秒間は「元に戻す」可。記録で使用中の豆・レシピは削除不可。
- **レシピのサムネイル**: レシピ編集画面の「器具の写真」で器具ごとに写真を設定（中央を正方形に切り抜き 192px の JPEG で端末内に保存）。未設定はアイコン。
- **定期バックアップのお知らせ**: データ画面で 毎月末（既定）/ 毎週日曜 / しない。期日以降に書き出していなければ記録画面の上にお知らせ。iPhone の Web アプリは閉じている間に動けないため、完全自動ではなく1タップ保存。

## データの考え方
- 記録には「その時に使ったレシピ内容（注湯ステップ含む）」をコピーして保存します。
  後でレシピを上書きしても、過去の記録の内容は変わりません。
- 記録画面でレシピの数値などを変えると「変更あり」として記録されます。
  「別レシピとして保存する」にチェックすると、新しいレシピとしても登録されます（元のレシピは残る）。

## 書き出しJSONの形式（schemaVersion 6）
```
{
  "format": "coffee-brew-log", "schemaVersion": 6, "appVersion": "1.6.0",
  "exportedAt": "2026-12-13T08:30:00+09:00",
  "counts": { "beans": n, "recipes": n, "brews": n },
  "beans":   [{ id, name, origin, producer, farm, processor, altitudeM, process, varieties[], roastLevel, roastDate, shop, colorHex, createdAt, updatedAt }],
  "recipes": [{ id, name, device, doseG, waterMl, waterTempC, grinder, grindSize, steps[], basedOnRecipeId, createdAt, updatedAt }],
  "brews":   [{ id, brewedAt, beanId, beanName,
                bean{origin,producer,farm,processor,altitudeM,process,varieties,roastLevel,roastDate,shop,colorHex}, daysSinceRoast,
                recipeId, recipeName, recipeModified, recipe{device,doseG,waterMl,waterTempC,grinder,grindSize,steps[]},
                brewTimeSec, brewTime, yieldAmount, yieldUnit, bypassAmount, totalAmount, extractionYieldPct, tdsPct, tasteComment, createdAt, updatedAt }]
}
```
- `device`: 既定の3器具は `"V60"` / `"V60 Neo Switch"` / `"AeroPress"`（「エアロプレス」等と入力しても既定値にそろえる）。それ以外は入力した名前。
- `processor` 精製所 / `altitudeM` 標高(m, 文字列。"1800-2100" のような範囲も可) / `process` 精製方法 / `varieties` 品種（文字列の配列。schemaVersion 3 までは単一の `variety`。読み込み時に配列へ変換）/ `producer` 生産者 / `farm` 農園 / `origin` 生産地 / `colorHex` パッケージの色 `"#RRGGBB"`（未設定は ""）。
- `yieldUnit` は `"ml"` または `"g"`。`brewTime` は "2:45" 形式、`brewTimeSec` は秒数。日時はタイムゾーン付きISO形式。
- `extractionYieldPct` 抽出収率 EXT(%)、`tdsPct` TDS(%)（v1.3.0〜。未入力は null）。
- `devices`（schemaVersion 3〜）: 器具の写真 `[{ device, photo(data URL), updatedAt }]`。分析には使わない。
- `grinder` グラインダーの種類（v1.5.0〜、未入力は ""）。
- `bypassAmount` 抽出後の加水（バイパス、v1.6.0〜、未入力は null）、`totalAmount` 総コーヒー量 = yieldAmount + bypassAmount（書き出しのみ。単位は yieldUnit）。
- 互換性: schemaVersion 1〜5 のファイルも読み込める（新項目は空で補う。単一の variety は varieties 配列へ。devices が無いファイルでは端末内の写真を残す）。端末内の豆の品種は起動時に配列へ移す（v1.3.0）。

## 更新を配布するとき
`sw.js` の `CACHE` の版数（例 `coffee-log-v1.2.3`）と `app.js` の `APP_VERSION` を上げてください。
