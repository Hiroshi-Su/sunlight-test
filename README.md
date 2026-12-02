# sunlight-test
ソラシティ カンファレンスセンター前ロビーに設置する「日差しと連携するジェネラティブ映像」の第一段階の検証用リポジトリ。
太陽位置の計算（NOAA / Meeus 簡略法）と、それをスクリーン座標の光の向きへ変換する式が正しいかを、three.js の 3840×1080 プレビューと自動テストで確認する。

公開しているドキュメントは、システムの構成と使い方に関するものだけ：

- [docs/system.md](docs/system.md)：PC の中の仕組み（気象データ・現地の設定・更新・UPS）のシステム構成（構成図は [本番](docs/diagrams/system-production.png)・[検証用](docs/diagrams/system-verification.png)）
- [docs/room-box.md](docs/room-box.md)：room モードの空間（箱）の仕様
- [docs/step-parts.md](docs/step-parts.md)：STEP の部屋の描き方と、部品ごとのテクスチャの使い方
- [docs/weather.md](docs/weather.md)：作った天気の仕組み
- [docs/met-norway.md](docs/met-norway.md)：MET Norway の予報を使うときに守ることと、取りに行く仕組み

各モードのくわしい仕様・検証の記録・機材の選定・調べものなど（本文で `docs/room.md` などとして出てくるもの）は、手元だけに置いていて公開していない（`.gitignore`）。描画は WebGPU で行い、使えない環境では自動で WebGL2 になる。

## セットアップ

```sh
npm install
npm run dev          # http://localhost:5173/
```

PC ごとの設定（`.env`。Git には上げない）：

```sh
cp .env.example .env   # 値を書く。書かない項目は使わない
```

| 名前 | 内容 |
|---|---|
| `SORACITY_LATITUDE` / `SORACITY_LONGITUDE` | 太陽の計算に使う緯度・経度（両方書く）。`config/site.json` の場所の値を上書きする。場所の緯度経度を公開のリポジトリに書かずに使うためのもの |
| `SORACITY_SITE` | 上書きする場所（`config/site.json` の `sites` の名前）。書くと表示する場所もこれにする。書かなければ `activeSite` |

開発サーバー（ブラウザ）は起動したときに、アプリは起動したときに `.env` を読む（書き換えたら起動し直す）。書き方が誤っている（片方だけ・数でない・範囲外・ない場所の名前）ときは、設定の誤りとして止まる。

Python 側のテストも動かす場合（基準値の生成に pvlib を使う）：

```sh
python3 -m venv .venv
.venv/bin/pip install pvlib
```

## コマンド

| コマンド | 内容 |
|---|---|
| `npm run dev` | 開発サーバー（保存すると即反映） |
| `npm run build` | `dist/`（描画側）と `dist-electron/`（Electron 側）を出力 |
| `npm run typecheck` | TypeScript の型チェック |
| `npm test` | TypeScript 版のテスト（計算・設定の検証） |
| `npm run test:py` | Python 版のテスト |
| `npm run check` | 型チェック＋全テスト（TypeScript・Python） |
| `npm run fixtures` | 基準値 `tests/fixtures.json` を再生成（pvlib が必要） |

## 検証画面

- 上段：3840×1080 のスクリーン（ブラウザ幅に縮小表示）。光の進む向きを矢印と光の広がりで表示
- 平面図：北が上、中心が鑑賞者。スクリーン（青）、窓（緑）、太陽の軌跡（金＝窓から光が入る区間）
- 1日の太陽高度グラフ：金の帯が窓から光が入る時間
- 計算値：方位角・高度・赤緯・均時差・光ベクトル・窓への入射など
- 天気の値：MET Norway の今の値と、表示している日時・場所の作った天気を並べた表（room の「天気の値を見る」と同じ形。アプリではメイン側から届く値、開発サーバーではアプリが保存した `data/weather-cache.json` の値を使う。開発サーバーは MET Norway に取りに行かない）

操作：

- 「現在時刻」：実時間で表示（検証場所で実際の日差しと見比べる用）
- ▶ と倍率：早送り再生
- スライダー／日付：任意の日時へ移動
- 矢印表示（初期 ON）／縞表示（窓枠の影、初期 OFF）

URL パラメータ：

| パラメータ | 例 | 内容 |
|---|---|---|
| `t` | `?t=2026-09-24T10:00` | 開始日時（現地時刻）。指定時は停止状態で開く |
| `site` | `?site=production` | `config/site.json` のどの場所を使うか |
| `mode` | `?mode=visuals` | 表示モード（`verify` / `visuals` / `room` / `kiosk`）。画面上部の「モード」のスイッチでも切り替えられる |
| `window` | `?window=ceiling` | room モードで最初に表示する窓の位置（`right` / `left` / `ceiling` / `ceiling-left`（天窓＋左））。設定ファイルは変わらない |
| `winW` / `winH` / `sill` | `?winW=1.5&winH=1.2` | room モードで最初に表示する窓の幅・高さ（天窓では奥行き）・床から窓の下端までの高さ（m）。設定ファイルは変わらない |
| `clouds` / `screen` | `?clouds=1&screen=1` | room モードで窓の外の空の雲、スクリーンへの映像の投影を最初からオンにする（`?screen=映像の ID` で映す映像も指定できる） |
| `pool` / `sea` / `ripples` | `?pool=1&sea=1` | room モードの水のオプション（床の水盤／窓の外の海／窓の外の水面の反射）を最初からオンにする |
| `scene` | `?scene=ink-bleed` | 表示する映像を一時的に切り替える（`config/visuals.json` は変わらない） |
| `gpu` | `?gpu=webgl` | WebGL2 で描く（既定は WebGPU。使えない環境では自動で WebGL2。[docs/webgpu.md](docs/webgpu.md)） |
| `animTime` | `?animTime=100` | 映像の動きの時間を止める（秒）。WebGPU と WebGL2 の見比べや、同じ絵の撮影用 |

## Electron アプリ（検証・visuals・room・展示の 4 モード）

| 値 | モード | 内容 |
|---|---|---|
| `verify` | 検証（既定） | 平面図・高度グラフ・計算値で、太陽の計算を確かめる |
| `visuals` | 映像の制作 | 映像の切り替え・調整・保存 |
| `room` | 部屋のプレビュー | 仮想の部屋に光と影を再現する |
| `kiosk` | 展示 | 3840×1080 の枠なしウィンドウに絵だけを出す（既定は room の絵。`config/app.json` の `kioskContent`） |

検証・visuals・room の画面上部に「モード」のスイッチ（検証／visuals／room／展示）がある。ブラウザでは URL の `mode` を差し替えて開き直し（時刻を指定して見ているときは、その時刻を URL の `t` で引き継ぐ。「現在時刻」に戻すと `t` は消え、次のモードも現在時刻で開く）、アプリではアプリ本体がウィンドウを作り直す（`Ctrl/Cmd + Shift + M` と同じ）。展示モードは映像だけを出すのでスイッチは出ない。戻るときはアプリでは `Ctrl/Cmd + Shift + M`、ブラウザでは URL の `mode` を変える。

| コマンド | 内容 |
|---|---|
| `npm run app` | 検証モード（デフォルト）：検証画面をアプリのウィンドウで表示 |
| `npm run app:visuals` | visuals モード：映像の制作・調整（シーン切り替え、調整パネル、プレビュー） |
| `npm run app:room` | room モード：仮想の部屋に日差しを再現するプレビュー（[docs/room.md](docs/room.md)） |
| `npm run app:kiosk` | 展示モード：3840×1080 の枠なしウィンドウ（room の絵か visuals で保存した映像を表示、カーソル非表示）。room の絵のときは、キー P でパネル・F で FPS・W で気象データを重ね、Ctrl（Mac は ⌘）+ Shift + P でパネルを別のウィンドウに出す |
| `npm run app:kiosk:fit` | 展示モードを、使っているディスプレイの横幅に合わせて出す（計算は展示と同じ 3840×1080 のまま縮めて出す。縦は 32:9 で上下の真ん中。展示の PC 以外で確かめる用）。`config/app.json` の `kioskSize` を `"fit"` にしても同じ |
| `npm run app:kiosk:tri` | 展示モードを、FHD 3 面（5760×1080）で描き、3 つに切って 3840×2160 の 4 分割の左上・右上・左下に出す（右下は黒）。4K を 4 分割する機器で 3 台のプロジェクターに出す検証用。ウィンドウは `config/app.json` の `window` の位置に 3840×2160 で出す。`-- --kiosk-size=fit` を付けると画面の幅に合わせて縮めて出す。`config/app.json` の `kioskLayout` を `"tri"` にしても同じ |
| `npm run app:kiosk:center-fit` | 展示モードを、正面のプロジェクター（②）に 32:9 の全体を比率そのままで入れる形で立ち上げる（1920×540、上下は黒。左右は切れない） |
| `npm run app:kiosk:center` | 展示モードを、正面のプロジェクター（4 分割の右上 ②）だけに 16:9 で映す形で立ち上げる（① と ③ は黒）。V で tri のほかの出し方に切り替えられる。`--kiosk-layout=tri-wide` / `tri-cams` でも、それぞれの出し方から始められる |
| `npm run app:forever` | 監視スクリプト付きで起動。アプリが異常終了したら自動で起動し直す（長期稼働テスト用）。展示モードで動かす場合は `npm run app:forever -- --mode=kiosk` |
| `npm run logs` | ログの集計（期間・FPS・メモリの推移・異常と復帰の履歴）。`-- 2026-09-25` でその日以降に絞る |

キー操作：

| キー | 内容 |
|---|---|
| `Ctrl/Cmd + Shift + Q` | 終了（監視スクリプトも止まる） |
| `Ctrl/Cmd + Shift + M` | モードの切り替え（検証 → visuals → room → 展示 → 検証）。展示モードから戻るときにも使う |
| `Ctrl/Cmd + Shift + I` | DevTools |
| `D` | 矢印表示の切り替え（展示モードでは初期 OFF） |
| `G` | ガイド表示の切り替え（visuals モード） |
| `P` | パラメーターのパネルを画面の右に重ねる（展示モードで room の絵のとき。出している間だけカーソルが出る） |
| `F` | FPS・描画の方式・計算の解像度・時刻を左上に重ねる（展示モードで room の絵のとき） |
| `W` | 気象データ（MET Norway・作った天気・画面に使っている値）を左上に重ねる（展示モードで room の絵のとき・検証モード・room モード。検証モードには「画面に使っている値」の列はない） |
| `V` | 展示モードの tri の出し方を、fit（32:9 の絵を比率そのままで真ん中に、両端は黒。既定）→ wide（48:9 で 3 面いっぱい、縦が狭い）→ cams（3 台のカメラで左・正面・右の壁に 90° ずつ。見る人は部屋の真ん中。試作・WebGPU だけ）→ center（正面の ② だけに 16:9 で映す。① と ③ は黒。左右は切れる）→ center-fit（② に 32:9 の全体を入れ、上下は黒）の順に切り替える。URL では `?layout=tri` / `tri-wide` / `tri-cams` / `tri-center` / `tri-center-fit` |
| `L` | プロジェクターの位置合わせ用のテスト模様（3 面を通して続く方眼・真ん中の高さの黄色い線・上下の端の赤い線・斜めの線・面の番号）に切り替える。もう一度 `L` で絵に戻る（展示モードの tri のとき） |
| `M` | 展示のウィンドウを動かす帯を上に出す。帯をドラッグするとウィンドウそのものが動く。もう一度 `M` か `Esc` で終わり（展示モードで room の絵のとき。アプリのときだけ） |
| `Ctrl/Cmd + Shift + P` | パネルを別のウィンドウに出す。もう一度押すか、そのウィンドウを閉じると戻る（展示モードで room の絵のとき。展示のウィンドウより上に出る） |

展示モード（room の絵）を確かめるとき：

- 絵は保存した room の設定（`config/room.json`）で描く。パネルで変えた値はすぐ絵に出るが、既定として残すのは「今の設定を既定にする」を押したときだけ
- 天気で雲を動かすところを見るなら、room モードで「天気で雲・風を動かす」をオンにして保存しておく。MET Norway の値は `config/app.json` の `weatherSource` を `"met"` にしたときだけ届く（`.env` の `MET_NORWAY_USER_AGENT` も要る）
- 描画の重複計算を削減：I・Hの同じ位置の網目を共有し、Hの色ずれがないサンプルも再利用する。1点描画では画素中央の交差判定を再利用し、照り返しの平滑化でも中央点の再判定を省略する。解像度・光線数・色や動きの設定は変更しない。
- room / kiosk（room）の処理時間は **T キー**で計測・表示を開始／停止する（dev / app 共通）。再開すると履歴をリセット。CPUの部屋更新・描画命令と、GPUの海の波生成・面ごとの集光・照り返し・魚と植物・カーテン・雲・最終描画の平均／最大msを表示する。GPUは実行した直近120回の値で、隔フレームの処理は実行回のみ。省略した処理は「今回省略」。H・shell・海面反射は最終描画等に含まれるので、条件を固定してON/OFF比較する。MacのGPU区間値は参考値で、区間の合計はフレーム時間ではない。WebGLの魚・植物は影も含む。GPU計測非対応時はCPU値のみ表示。光の軌跡・ガイド・OSの画面合成はGPU区間の対象外。
- room / visuals のパラメーターパネルは起動時は非表示。P キー、または右上の「パラメーターを開く（P）」で画面右側に開閉でき、パネル内をスクロールして調整する（dev / app 共通）。原寸表示の引き伸ばし方の切り替えは I キー。
- 展示のウィンドウは 3840×1080 でいちばん上に出るので、画面 1 枚の PC では全体を覆う。試すだけなら `npm run app:kiosk:fit` で、ディスプレイの横幅に合わせて出す（計算は 3840×1080 のまま）
- 初めての起動は、WebGPU のシェーダーの組み立てでしばらく絵が出ないことがある（2 回目から速い）

`config/site.json` はアプリ起動時に読むので、値を変えたらアプリを再起動するだけでよい（ビルド不要）。起動時に内容を検証し、誤りがあれば問題点をまとめてエラー表示・`logs/config-error.log` に記録して終了する（監視スクリプトも再起動せずに止まる）。アプリの動作設定は `config/app.json`：

| 項目 | 内容 |
|---|---|
| `mode` | 起動時のモード `"verify"`（デフォルト）/ `"visuals"` / `"room"` / `"kiosk"`。起動引数 `--mode=` で上書き |
| `window` | 展示モードのウィンドウ位置・サイズ。2 台のプロジェクターを OS 上で横並びにし、左端のディスプレイの原点に合わせる |
| `forceDeviceScaleFactor` | 表示の倍率。OS の表示スケール（Retina の 2 倍、Windows の 125% など）を無視して 1px = 1px にする。`null` で OS に従う。下の「表示の倍率」 |
| `dailyReloadAt` | 毎日ページを再読み込みする現地時刻（`"04:00"`、`null` で無効） |
| `statsIntervalSec` | 稼働状況をログに書く間隔 |
| `heartbeatTimeoutSec` | 描画が止まったと判断して復帰処理に入るまでの秒数 |
| `kioskContent` | 展示モードで出すもの。`"room"`（既定）= room モードの絵（保存した room の設定で描く）/ `"visuals"` = visuals で保存した映像 |
| `kioskLayout` | 展示モードの絵の並べ方。`"wide"`（既定）= 3840×1080 の 1 枚 / `"tri"` = 5760×1080 で描き、3 つに切って 3840×2160 の 4 分割の左上・右上・左下に入れる。横の見える範囲は wide と同じで、縦が狭くなる。起動引数 `--kiosk-layout=tri` でも指定できる |
| `kioskSize` | 展示モードのウィンドウの大きさ。`"actual"`（既定）= `window` の位置・大きさのまま / `"fit"` = `window` の位置にあるディスプレイの横幅に合わせる（計算は 3840×1080 のまま）。起動引数 `--kiosk-size=fit` でも指定できる |
| `startupGraceSec` | 読み込みの直後、「応答なし」でも復帰処理に入らず待つ秒数（省くと 180）。Windows で room モードを初めて開くと、シェーダーの組み立てで約 40 秒止まるため（[docs/windows-check.md](docs/windows-check.md)） |
| `logDir` | ログの出力先 |

**表示の倍率**：

- `forceDeviceScaleFactor` は、起動するときのスイッチ（`--force-device-scale-factor`）として Electron に渡す。macOS では、アプリの中でスイッチを足しても効かない（画面の倍率がもう決まっている）ため。`npm run app` 系は `scripts/launch.ts`、`npm run app:forever` は `scripts/supervise.ts` を通して起動し、どちらも `scripts/electron-args.ts` で設定を読んでスイッチを付ける。`electron .` を直接呼ぶと、macOS では効かない
- 起動したら、つながっている画面と倍率をログに書く（`displays`。画面の抜き差しや OS の表示の設定を変えたときにも書く）。描画側の実際の倍率（`devicePixelRatio`）を設定と比べて、同じなら `scale`、違えば `scale-mismatch`（警告）を書く。`npm run logs` の「表示の倍率」に、最後の画面の一覧と描画の倍率が出る（`scale-mismatch` は「異常・復帰」にも出る）
- 状態表示（visuals・検証の 1 行目、room）にも `倍率 1` のように出る
- 倍率を強制しているときは、どの画面も強制した倍率として報告される（Retina の画面も `倍率 1`）
- 倍率は、映像の計算の重さ・解像度には効かない（映像はいつも 3840×1080 の画素で計算する）。効くのは、ウィンドウの位置と大きさ、画面の画素との対応

長期稼働のための仕組み：

- スリープ・画面オフの防止、バックグラウンド時の描画間引きの無効化
- 描画が 10 秒ごとにハートビートを送信。途絶えたら描画プロセスを落として読み込み直し、それでも戻らなければウィンドウごと作り直す。ただし読み込みの直後は `startupGraceSec`（既定 180 秒）のあいだ待つ（初回のシェーダーの組み立てを途中で止めないため）
- 描画プロセスのクラッシュ、応答なし、WebGL コンテキストロスト・WebGPU の装置の喪失を検知して自動復帰。WebGPU の命令の誤りはログに記録（`gpu-error`）
- 毎日決まった時刻に再読み込み（メモリの蓄積をリセット）
- アプリ本体が落ちたら監視スクリプトが 5 秒後に起動し直す（10 分に 5 回以上なら 60 秒待つ）
- `logs/YYYY-MM-DD.log`（JSON Lines）に起動・復帰・エラー・5 分ごとの稼働状況（FPS、メモリ、太陽の値）を記録。監視スクリプトの記録は `logs/supervisor.log`

## visuals モード（映像の制作）

開発サーバーでは `http://localhost:5173/?mode=visuals`、アプリでは `npm run app:visuals`。

- **シーン**：映像を切り替え、パラメータをその場で調整する
- **時刻**：現在時刻／再生・早送り（1 日を 1 分で見る、など）／時刻・日付の指定
- **プレビュー**：外光シミュレーション（黒が浮いて色が浅くなる見え方。日差しに連動も可）、矢印、ガイド（ガラスの継ぎ目、2 台の投影の重なり幅）
- **出力**：明るさの下限・上限（純黒・純白を避ける。展示モードにも効く）
- **保存**：PNG 書き出し（3840×1080）、設定の保存（`config/visuals.json`。Electron と開発サーバーのどちらでも保存できる）

展示モードは `config/visuals.json` の `activeScene` とその調整値で表示する。プレビュー（外光シミュレーション・ガイド）は展示には出ない。

### 映像（シーン）の追加

1. `src/scenes/` にファイルを作り、`SceneDef`（`src/scenes/types.ts`）を export する。`color-field.ts` がひな形
2. `src/scenes/index.ts` の `SCENES` に追加する（パネルの選択肢に並ぶ）

シーンは毎フレーム `SceneInput`（太陽の位置、`light`、光の入り具合 `lit`、色温度と光の色、空の色、現地時刻、経過時間）と調整値を受け取って描く。出力範囲の制限・ディザは最終パス（`src/stage.ts`）で全シーン共通にかかるので、シーン側では不要。時間で流す値は GPU の精度対策として `wrap()` で巻き戻して渡す。

## room モード（仮想の部屋での日差しプレビュー）

開発サーバーでは `http://localhost:5173/?mode=room`、アプリでは `npm run app:room`。

白いボックスの仮想の部屋（sunabako のようなホワイトボックス空間が参考）に、計算した日差しを**パストレーシング**で再現する。窓から入る直射日光と空の光、床・壁・天井での照り返し、太陽の大きさ（0.53°）による影の縁のぼけを計算するので、時刻とともに動く光と影を、実際の室内に近い見え方で確認できる。止めておくとフレームが重なって、ざらつきが減っていく。詳しくは [docs/room.md](docs/room.md)。

- マウスドラッグで視点を回転、ホイールでズーム、右ドラッグで平行移動（three.js の `OrbitControls`）
- **水平線の高さ**：パネルの「視点・パース合わせ → 水平線の高さ」（画面の上 0 〜 下 1。既定 0.75 = 上から 3/4、`?horizon=0.6` でも指定可）。マウスで動かす視点のとき、視点を傾けずにレンズを上下にずらして水平線を動かす（壁の縦の線はまっすぐのまま）。部屋の外にいるときは、描くときだけ目の高さも下げ、部屋の手前の面での画面の枠を変えない（天井より上の部屋の外が写らないように）。現地に合わせた視点（固定）では使わない
- **今の設定を既定にする**：パネルのいちばん上のボタン。パネルの全部の値と、マウスで動かした視点を `config/room.json` に保存し、次に開いたときにその設定・視点から始める（部品ごとの画像もここに入る）
- 時刻の操作パネルは visuals モードと共通（現在時刻・再生・早送り・時刻や日付の指定）
- 「光の計算」で照り返しの回数（0 にすると照り返しなし）、ざらつきをならすか、露出を変えられる。「重さを測る（60 フレーム）」で今の設定の 1 フレームの時間を測れる。1 フレームで追う光線の本数は `?spp=4` などで変更可（既定 2）
- 窓の位置（`window.side`）・緯度経度が変わっても、`src/solar.ts` の光ベクトルを部屋の座標として使うのでコードの変更は不要（設定を変えるだけでよい）
- パネルの「部屋 → 窓の位置」で右・左・天井（天窓）・天窓＋左を切り替えられる（`?window=right` でも指定可。既定は天窓）。room モードの表示と光の計算だけの切り替えで、設定ファイルは変えない
- 窓の大きさ（幅・高さ・床からの高さ）もパネルのスライダーで変えられる（`?winW=1.5&winH=1.2&sill=0.9` でも指定可、m）。これも room モードだけの変更
- パネルの「水」で、水面の光の揺らぎを 3 種類それぞれオン・オフできる：床の水盤（`?pool=1`）、窓の外の海（`?sea=1`）、窓の外の水面の反射で天井・壁に揺らぐ光（`?ripples=1`）。詳しくは [docs/room.md](docs/room.md) の 6 章
- パネルの「空・雲 → 雲の描き方」で、窓越しに見える空の雲の描き方を選べる：1：2D の模様（既定・いちばん軽い）・2：2D の雲＋光のふり・3：簡単な立体・4：立体（ゲームの作り方）・5：立体＋多重散乱（`?cloudMethod=flat / lit / relief / volume / volumeMS`）。「雲のまだらさ」（雲の多い所と晴れ間の多い所）と「雲のかたまり」（1 つずつ分かれた大きさのちがう塊）で、雲の群れ方を変えられる（どちらも既定 0.5、0 で前の模様。`?cloudPatchy=0〜1&cloudClump=0〜1`。全部の描き方と雲の影に効く）。2〜5 は高い所の筋雲（巻雲）も重ねる（「筋雲の濃さ」と「筋雲の筋の太さ」で調整。太さを 0 に近づけるほど筋が細く薄くなる。`?cirrusWidth=0〜1`）。選んだ描き方のコードだけをシェーダーに入れるので、切り替えると部屋を作り直す。照り返し・海の映り込み・雲の影は、どれを選んでも 2D の軽い計算
- 窓・ガラス越しに見える空に、太陽の円盤（本物の見かけの大きさ）を描く。雲がかかると、見えている雲と同じように隠れる。パネル「空・雲」の「窓から見える太陽の円盤を描く」で消せる
- パネルの「構造を見る（デバッグ）」で、視線が最後にどこへ行くかを色で塗り分けられる（光の計算はしない。保存しない）。「ガラスに映る視線の行き先」（`?debug=reflect`）は、ガラスで跳ね返った視線が空・太陽や月・海・窓枠の厚み・壁などのどこに当たるかを塗る（ガラスに映る太陽が窓枠で欠ける所などがわかる）。「窓・ガラスを通る視線の行き先」（`?debug=through`）は、窓の外の太陽・月の向きと、海の光の道ができる帯を塗る。「太陽と月の通り道・高度と方位の目盛りを重ねる」（`?debugSky=1`）は、その日の太陽と月の通り道（1 時間ごとの時刻つき）、今の方位・高度、正面から何度の向きか、ガラスに映る通り道（点線）を画面に重ねる
- パネルの「空・雲」で窓の外の空に雲を流せる（`?clouds=1`）。雲が太陽を横切ると日だまりが暗くなる。「スクリーン」で奥の壁のスクリーンに visuals の映像を映せる（`?screen=1`、映像は `config/visuals.json` の保存値で描く）。詳しくは [docs/room.md](docs/room.md) の 7 章
- パネルの「光の軌跡」で、部屋の中央を漂うたくさんの光の線（three-line-trails と同じ考え方の演出を書き直したもの）の出し消しと見え方を変えられる（既定では出さない。`?trails=1` で出す）。[docs/room.md](docs/room.md) の 7.4 節
- パネルの「ライト（夜）」で、太陽が沈むと点く鑑賞者の頭上のスポットライト（最大 4 台、明るさ・広がり・向き・位置・色をライトごとに変えられる）。[docs/room.md](docs/room.md) の 8 章
- フレームの速さは `?fps=30` で 30fps に固定できる（どのモードでも。room モードはパネルの「解像度 → フレームの速さ」でも切り替えられ、「部屋の設定を保存」で残せる）
- パネルの「視点・パース合わせ」で、現地の空間と映像を合わせる（投影面と目の位置の実寸・部屋の寸法・四隅の位置合わせ・合わせるための線）。[docs/room.md](docs/room.md) の 9 章
- パネルのいちばん上の「部屋の設定を保存」で、パネルの値を `config/room.json` に保存し、次に開いたときに読む（読む順：コードの既定 → 保存した値 → URL）。[docs/room.md](docs/room.md) の 10 章

## 設定（`config/site.json`）

場所ごとの値をまとめたファイル。JS・Python（TouchDesigner）の両方がこれを読む。

```json
{
  "activeSite": "verification",
  "sites": {
    "verification": {
      "latitude": 35.692948823007555,
      "longitude": 139.7832292459908,
      "utcOffsetMinutes": 540,
      "screen": { "facingAzimuth": 66, "azimuthReference": "magnetic", "magneticDeclination": -7.5 },
      "window": { "side": "right", "facingAzimuth": null, "widthM": 4, "heightM": 2.4, "sillHeightM": 0.4 },
      "room": { "widthM": 10, "depthM": 6, "heightM": 3.2 }
    }
  }
}
```

| 項目 | 内容 |
|---|---|
| `facingAzimuth` | 鑑賞者がスクリーンを見る向き（北=0°, 東=90°, 時計回り） |
| `azimuthReference` | `"magnetic"`＝コンパスで測った値、`"true"`＝地図・図面の真北基準 |
| `magneticDeclination` | 磁気偏角（西偏は負）。真北基準 = コンパス値 + 偏角。東京付近は約 −7.5°（国土地理院の値で要確認） |
| `window.side` | 窓の位置。鑑賞者から見て `"left"` / `"right"` の壁、`"ceiling"`（天窓）、または `"ceiling-left"`（天窓＋左の壁の窓） |
| `window.facingAzimuth` | 窓が斜めの場合などに、窓の外向き方位（真北基準）を直接指定。`null` なら `side` から算出 |
| `window.widthM` / `heightM` / `sillHeightM` | 窓の実寸（m）と床からの高さ。room モードでのみ使用。壁の窓は幅＝奥行き方向、天窓は幅＝左右・高さ＝奥行き方向（`sillHeightM` は使わない）。現地未計測の仮値 |
| `room.widthM` / `depthM` / `heightM` | room モードで表示する仮想の部屋の寸法（m）。実寸ではなく、光の見え方を確認するための仮のボックス |
| `utcOffsetMinutes` | 現地の UTC オフセット（JST = 540）。PC のタイムゾーン設定に依存しない |

本番の値が決まったら `sites` に `production` を追加し、`activeSite` を切り替える。

## 座標の約束

- 方位角：真北 = 0°、東 = 90°（時計回り）。高度：水平 = 0°。大気差補正なし
- 光ベクトル `light` は光の**進む向き**をスクリーン座標で表したもの
  - `x`：右が +、`y`：上が +、`z`：スクリーンの奥（鑑賞者から離れる向き）が +
  - `dirX`, `dirY`：`(x, y)` を正規化したもの。画面内の光の帯・影の向きに使う
- `windowIncidence`：太陽方向と窓の外向きとの cos（天窓は外向きが真上なので `sin 高度`）。`高度 > 0` かつ `> 0` のとき「窓から光が入る」
  - 周囲の建物による遮蔽は未考慮（現地観察で遮蔽テーブルを作る予定）

## 構成

```
config/site.json          場所ごとの設定（TypeScript / Python 共通）
config/app.json           アプリの動作設定
src/config.ts             設定ファイルの型と検証
src/solar.ts              太陽位置・スクリーン座標変換（three.js 非依存）
src/solar.py              同じ式・同じ API の Python 版（TouchDesigner 用）
src/main.ts               検証画面・展示画面（状態管理・描画ループ・UI）
src/stage.ts              描画の本体（中間バッファ・最終パス：出力範囲・外光シミュレーション・ディザ）
src/clock.ts              表示する時刻（現在時刻・早送り・指定）
src/scenes/               映像（シーン）。types.ts がインターフェース、index.ts が一覧。各映像は GLSL（WebGL2）と WGSL（WebGPU）のシェーダーを持つ
src/gpu/                  WebGPU の土台（webgpu.ts：装置・全画面の描画・画像・GPU 時間、layout.ts：値の並べ方、stage.ts：描画の本体）
src/room/scene.ts         room モードの入口（視点の操作と、描く方式の選択）
src/room/core.ts          room モードの 1 フレームごとの値の計算（描く方式によらない）
src/room/gl.ts・gpu.ts    room モードのパストレーシング（gl.ts：WebGL2・GLSL、gpu.ts：WebGPU・WGSL）
src/room/daylight.ts      大気を通った日差しの強さ・空の明るさ
src/room/water.ts         room モードの水の波（水面の光の揺らぎ）
src/ui/                   各モードの UI（verify.ts・visuals.ts・room.ts・time-controls.ts が共通の時刻パネル、mode-switch.ts がモードのスイッチ）
config/visuals.json       映像の選択と調整値（visuals モードから保存）
vite.config.ts            開発サーバーでの visuals.json 保存
src/palette.ts            太陽高度 → 空の色・色温度（仮値）
src/diagram.ts            平面図・高度グラフ・矢印
src/bridge.ts             Electron と描画側で共有する型
electron/main.ts          Electron メインプロセス（ウィンドウ・監視・ログ）
electron/preload.ts       描画側への設定の受け渡し
scripts/build-electron.ts electron/ を dist-electron/ へ変換（esbuild）
scripts/launch.ts         Electron を 1 回起動する（npm run app 系。表示の倍率のスイッチを付ける）
scripts/electron-args.ts  Electron の起動引数（config/app.json の表示の倍率）
scripts/supervise.ts      異常終了時の自動再起動
scripts/log-summary.ts    ログの集計
tests/gen_fixtures.py     NREL SPA（pvlib）とベクトル射影で基準値を生成
tests/fixtures.json       基準値（190 ケース）
tests/solar.test.ts       計算のテスト
tests/config.test.ts      設定検証のテスト
tests/test_solar.py       Python 版テスト
```

`solar.ts` と `solar.py` は同じ `fixtures.json` でテストしているため、どちらかを変えたら `npm run check` で両方のテストを通すこと。

TypeScript は Node 24 の型除去でそのまま実行している（テスト・スクリプト）。そのため enum など変換が必要な構文は使わない（`erasableSyntaxOnly`）。

## 検証結果

- 太陽位置：NREL SPA との差は最大 約 0.013°（190 ケース、TypeScript・Python とも）
- スクリーン座標変換：ベクトル射影による独立計算と 1e-9 以内で一致

## TouchDesigner で使う場合

`src/solar.py` を Text DAT に貼るか、モジュールとして import する。

```python
site = resolve_site(load_config('config/site.json'))
state = solar_state(datetime.now(timezone.utc), site)
# state['sun']['azimuth'], state['light']['dirX'] などを Constant CHOP へ
```

## 今後

- 検証場所で実際の日差しと画面の向きを照合
- 本番の緯度経度・向き・窓の位置で検証
- 遮蔽テーブル、照度センサー、気象庁データの組み込み
- 常設向け：OS 起動時の自動起動、Windows の通知・更新・スリープ設定、アプリのパッケージ化
