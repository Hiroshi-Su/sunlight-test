# MET Norway の天気の予報（Locationforecast 2.0）を使う条件と、作り方

2026-11-25 に公式のページを読み直してまとめた。雲量を取る候補（気象庁のアメダスと組み合わせる案。[system.md](system.md) 4.2 節）。まだ使うと決めてはいない。

読んだページ：[Terms of Service](https://api.met.no/doc/TermsOfService)（2026-11-05 改訂）・[License](https://api.met.no/doc/License)・[FAQ](https://api.met.no/doc/FAQ)・[Locationforecast 2.0 の説明](https://api.met.no/weatherapi/locationforecast/2.0/documentation)・[HowTO](https://docs.api.met.no/doc/locationforecast/HowTO)・[Getting Started](https://docs.api.met.no/doc/GettingStarted)・[データの形](https://docs.api.met.no/doc/locationforecast/datamodel)・[Locationforecast の FAQ](https://docs.api.met.no/doc/locationforecast/FAQ)・[状態コード](https://docs.api.met.no/doc/StatusCodes)・[Web からの使い方](https://docs.api.met.no/doc/WebClients)（下書き）・[Nowcast 2.0](https://api.met.no/weatherapi/nowcast/2.0/documentation)

まだ読んでいないページ：出典の書き方のくわしい決まり（[Licensing and crediting](https://www.met.no/en/free-meteorological-data/Licensing-and-crediting)）・お知らせのメーリングリストの案内（`/doc/support`）。

## 1. まとめ

| 点 | 内容 |
|---|---|
| 料金 | 無料。**商用でも無料**（FAQ「Is this API free, even for commercial use? Yes!」。有料のアプリ・広告収入のあるサービスも含む） |
| ライセンス | NLOD 2.0 と CC BY 4.0 |
| 出典 | 「MET Norway」（The Norwegian Meteorological Institute）。例「Data from MET Norway」「Based on data from MET Norway」 |
| 登録・キー | いらない。代わりに、連絡先の入った User-Agent で名乗る |
| 回数 | アプリ全体で毎秒 20 回まで |
| 日本で取れるもの | 全世界の予報（ECMWF HRES、約 9km、6 時間ごとに更新）。観測ではなく予報 |
| 保証 | なし（SLA もなく、有料で保証を付けることもできない） |
| 使う前に | **規約は、責任のある人が読んで受け入れること**（2026-11 の改訂で追加。AI で作ったコードが規約に合っているかは、使う側の責任） |

## 2. 守ること（守らないと 403・429 で止められる）

### 2.1 名乗り方（User-Agent）

- アプリの名前（版は任意）と、連絡先を入れる。連絡先は、会社のメールアドレス（個人でない方がよい）・技術の連絡先のある Web サイト・誰でも issue を書ける GitHub のどれか。登録の要るフォーラム・非公開のリポジトリはだめ
- 規約の例：`acmeweathersite.com support@acmeweathersite.com`、`AcmeWeatherApp/0.9 github.com/acmeweatherapp`
- 使えない：何も入れない・`okhttp`・`Dalvik`・`fhttp`・`Java`・例の名前の `MyTestApp`（どれも 403）。でたらめな値・ブラウザのふりは不正な使い方で、ずっと止められる
- 送ったヘッダーは https://api.met.no/headers で確かめられる
- **このアプリでは**：`.env` の `MET_NORWAY_USER_AGENT` に書く（`.env.example` に例）。公開のリポジトリには書かない。名前を `SORACITY_` で始めないのは、`SORACITY_` の値は画面側（ビルドした画面のファイル）にも入るため

### 2.2 ブラウザから直接呼ばない

- ブラウザは User-Agent を変えられない（Chrome は設定しても送らない。Firefox は設定すると失敗する）。規約は「ブラウザ・スマホのアプリは API を直接呼ばず、手前の中継（自分のサーバー）を通す」ことを求めている
- 直接呼ぶと、見る人の IP アドレスと場所が MET Norway の記録（オスロ）に残る
- **このアプリでは**：取りに行くのはメイン側（Electron の Node.js）だけ（[system.md](system.md) 4.1 節の方針どおり）。画面側はもともと外部と通信できない設定

### 2.3 取りに行く回数と時刻

- 合計で毎秒 20 回まで（このアプリは 1 か所を数時間に 1 回なので、遠く届かない）
- 応答の `Expires` の時刻までは取り直さない
- 取り直すときは、前の応答の `Last-Modified` を**そのまま** `If-Modified-Since` に入れる。変わっていなければ `304`（本文なし）が返るので、前の値を使い続ける
- 同じ場所は、北欧の外では **3 時間より短い間隔で取り直さない**（北欧は 30 分）。日本の予報は 6 時間ごとに作り直される
- **毎時ちょうどに取りに行かない**。取る時刻を数分ずらす
- `HEAD` のあとに `GET` をしない。使わないときに取りに行かない

### 2.4 そのほか

- 緯度・経度は**小数 4 桁まで**（5 桁以上は 403、近いうちに 400）。高さ（m、整数）を付けると、気温を場所の高さに合わせて直してくれる
- HTTPS だけ。gzip と、転送（リダイレクト）に対応する
- サービスの名前に「Yr」を使わない。Yr・NRK・MET Norway が作ったように見せない
- 古い版は、`203` を返すようになってから約 1 か月で終わる。`203` はログに出して気づけるようにする
- 規約の変更は、メーリングリスト（api-users）か RSS（https://api.met.no/feed/changelog）で知らされる。**購読しておく**。動いているかは https://api.met.no/weatherapi/healthz

## 3. 出典の書き方

- 出典は「MET Norway」。データを取れるページへのリンクがあるとよい（必須ではない）
- CC BY 4.0 の決まり：出典を書く・ライセンスを書く（リンク）・**加工したことを書く**。MET Norway が作品を推薦しているように見せない
- 加工した値（このアプリは、予報の値をなめらかにつないで光に変える）を見せるときは、MET Norway の責任ではない加工したものだとわかるようにする
- 複数のサービスの値を混ぜるときは、どの値がどこから来たかをわかるようにする
- 置き場所：FAQ では、見つけやすければ**別のページ（クレジットのページ）でもよい**。キャプションについての決まりは、読んだページには無い（CC BY 4.0 は「状況に合った方法で」でよい）
- キャプションの例（[system.md](system.md) 4.2 節の例と同じ）：

```
気象データ：気象庁ホームページ（アメダス）、MET Norway（CC BY 4.0）をもとに作品内で加工
Weather data: Japan Meteorological Agency; based on data from MET Norway (CC BY 4.0)
```

## 4. 取れる値（Locationforecast 2.0 の complete）

`https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=…&lon=…`（GeoJSON。時刻は UTC）。`compact` は雲の量の合計だけなので、雲の高さごとの量のある `complete` を使う。

| 値 | 名前 | 映像での使い道の例 |
|---|---|---|
| 雲の量（%） | `cloud_area_fraction` | 光の雲の量・room モードの雲・日差しの強さ |
| 低い雲・中くらいの雲・高い雲（%） | `cloud_area_fraction_low`（2000m より下）・`_medium`（2000〜5000m）・`_high`（5000m より上） | 雲の厚さ・高さの見分け |
| 霧（%） | `fog_area_fraction` | もや |
| 気温（℃） | `air_temperature` | 陽炎の強さ |
| 湿度（%） | `relative_humidity` | 結露の曇り |
| 風速（m/s）・風向（度、吹いてくる向き） | `wind_speed`・`wind_from_direction` | 水面の波・雲の流れ |
| 突風（m/s） | `wind_speed_of_gust` | 揺れの強さ |
| 1 時間の雨量（mm） | `next_1_hours.details.precipitation_amount` | 雨の演出 |
| 天気の記号 | `next_1_hours.summary.symbol_code`（`rain`・`fog` など） | 雨・雪・霧の見分け |
| 晴れたときの紫外線の強さ | `ultraviolet_index_clear_sky` | 日差しの強さの目安 |

- 1 時間ごとの値は近い日だけで、その先は 6 時間ごと。突風・霧・紫外線は 60 時間より先には無い。**値が無い時刻・場所がある**ので、無くても動くようにする
- 日本では、全世界のモデルなので、北欧ほど細かくない（約 9km）。気温は高さで直すだけ
- Nowcast（2 時間先までの細かい予報）は、ノルウェー・スウェーデン・フィンランド・デンマークだけなので、日本では使えない

## 4.1 データの取り方（ゆっくり説明、2026-11-27）

**1. 1 回取ると、9〜10 日分の「予報の表」が届く**：「今の天気」を 1 つだけもらうのではなく、時刻ごとの値が並んだ表をまとめてもらう。前半は 1 時間ごと、後半は 6 時間ごと。

- どこまで先か：「for the next nine days」（[説明](https://api.met.no/weatherapi/locationforecast/2.0/documentation)）と「It is used for forecasts from 0 to 10 days.」（[データの形](https://docs.api.met.no/doc/locationforecast/datamodel)）の 2 つの記載がある
- 1 時間ごとの部分の長さ：北欧は 0〜60 時間（記載あり）。**日本（北欧以外）は記載なし**。もとの ECMWF のモデルは公開データで 90 時間まで 1 時間ごとなので、2 日半〜4 日ほどと見込む（推測）。規約を受け入れた後の最初の取得で確かめる
- 今の時刻から始まるのか、少し前の時刻も入るのかも、記載なし

**2. 表は MET Norway の側で 6 時間ごとに作り直される**（日本を含む北欧以外。1 日 4 回）。作り直されるまでは、何度取っても同じ表が返る。

**3. こちらは 3 時間ごとに「新しくなった？」と聞きに行く**：同じ場所は作り直しの間隔の半分以上あける決まり（「Please wait at least half of the corresponding interval before repeating the request.」[Locationforecast の FAQ](https://docs.api.met.no/doc/locationforecast/FAQ)）。前の表の `Last-Modified` を `If-Modified-Since` に入れて聞くので、作り直されていなければ 304（変わっていない）だけが返り、表は送られてこない。作り直されていれば、新しい表で手元の表を置き換える。10 分ごとに取ることは規約で禁止。

**4. 間は、手元の表から「今の値」を出し続ける**：1 分ごとに、前後の時刻の値をグラデーションのようにつないで今の値を出す（`metReadingAt`。例：10:00 の雲量 20%、11:00 の 35% なら、10:30 は 27.5%）。映像の側では、さらに 2 分ほどかけて近づける。取りに行かない 3 時間の間も、映像は変わり続ける。1 時間より短い変化（数十分だけのにわか雨など）は予報に入っていないので出ない。

**5. 1 日の流れの例**（時刻は例。作り直される正確な時刻は資料にない）

| 時刻 | すること | 手元の表 |
|---|---|---|
| 10:07 | 起動して取りに行く | 予報 A を保存 |
| 13:12 | 聞く → まだ作り直されていない（304） | A のまま |
| 16:15 | 聞く → 作り直されていた | 新しい予報 B に置き換え（値の差は 2 分ほどかけてなじませる） |
| 19:20 | 聞く → まだ | B のまま |
| 22:24 | 聞く → 作り直されていた | 予報 C に置き換え |

**6. 取れなかったとき**：手元の表を使い続け、10 → 20 → 40 → 60 分後に取り直す。表には 9〜10 日先まで入っているので、しばらくは予報の値が使える。最後に取れてから 24 時間を過ぎたら、作った天気に切り替える。表はファイル（`data/weather-cache.json`）に保存するので、起動し直しても続きから使える。

## 5. 作り方（準備したもの・これから作るもの）

### 5.1 準備したもの（2026-11-25）

`src/met-norway.ts`（ネットに触れない部分。テスト `tests/met-norway.test.ts`）

| 関数 | すること |
|---|---|
| `metUrl` | 緯度・経度を小数 4 桁で切り捨て、高さを付けた URL（`complete`） |
| `checkUserAgent` | User-Agent が決まりに合うか（空・使えない言葉・ブラウザのふり・連絡先なしを断る） |
| `metHeaders` | User-Agent・gzip・`If-Modified-Since`（前の `Last-Modified` をそのまま） |
| `nextFetchAt` | 次に取ってよい時刻：`Expires` と「前に取ってから 3 時間」の遅い方 ＋ 0〜10 分ずらす |
| `handleMetResponse` | 状態ごとの扱い。200 は保存・304 は前の値のまま・203 は使えるが知らせる・400/403/404/422 は止めて設定を直す・429/5xx/読めない答えはあとで取り直す |
| `metReadingAt` | 今の時刻の値。前後の時刻の値を直線でつなぐ（風向きは角度の近い方へ）。範囲の外の値は捨てる |

### 5.2 メイン側で取りに行く部分（2026-11-27 に作った）

**取りに行くかどうか**：`config/app.json` の `weatherSource` が `"met"` のときだけ（既定は `"none"`＝取りに行かない）。**規約を受け入れるまでは `"none"` のまま**にする。`"met"` でも、`.env` の `MET_NORWAY_USER_AGENT` が `checkUserAgent` に通らなければ取りに行かず、ログ `weather-disabled` に理由を出す。

| 部分 | ファイル | すること |
|---|---|---|
| 取りに行く | `electron/weather.ts`（`startMetFetcher`） | 起動時に `data/weather-cache.json`（Git に上げない）を読み、`Expires` と「前に取ってから 3 時間」を守って次の時刻を決める（起動し直しても守る）。時間切れは 10 秒 |
| 取れたとき | 同上 | 200・203・304：保存（一時ファイルから置き換え）し、描画側へ送る。次は `nextFetchAt`（＋0〜10 分ずらす） |
| 失敗したとき | 同上・`metRetryDelayMs` | ネットが切れた・時間切れ・5xx・読めない答え：保存した答えはそのまま、10 → 20 → 40 → 60 分後に取り直す。429：1 時間から倍に 6 時間まで。ログは状態が変わったときだけ |
| 止めるとき | 同上 | 400・403・404・422：設定を直して起動し直すまで取りに行かない（ログ `weather-stop`） |
| 値の古さ | `src/met-norway.ts`（`liveWeather`） | 取ってから 7 時間までは「最新」、24 時間までは「保存した値」、それより古ければ使わない（作った天気）。日本の予報は 6 時間ごとに作り直されるため（docs/system.md 4.5 節の 30 分・3 時間は、今の天気を取るサービスのときの値） |
| 描画側へ渡す | `electron/main.ts`・`src/bridge.ts`・`electron/preload.ts` | 起動時（`Bootstrap.weather`）と、1 分ごと・新しい予報を取れたとき（IPC `weather`）に、今の時刻の値（`metReadingAt`）を送る |
| 映像に使う | `src/ui/room.ts` | パネル「作った天気（試作）・MET Norway → 天気の出どころ」で「MET Norway」を選ぶ（`?weather=met`）。値がない・古すぎる・日時を動かしている（今から 1 時間より離れている）ときは作った天気。無い値（雨量など）も作った天気で埋める（`metAsWeather`）。値が変わるときは 2 分の時定数で近づける。状態表示に出どころ（最新・保存した値・取った時刻）を出す |

- 開発サーバー（ブラウザ）では取りに行かない（メイン側がないため、いつも作った天気）
- テスト：`tests/met-fetcher.test.ts`（fetch と時計を差し替え、間隔・保存・取り直し・止める・起動し直しを確かめる）。実際の MET Norway にはまだ問い合わせていない（規約を受け入れてから）

### 5.3 使い始める前にすること

- [ ] 規約（Terms of Service）を、責任のある人（会社側）が読んで受け入れる
- [ ] 連絡先を決める（保守をする側の役割のメールアドレスがよい。決まるまではユーザーの連絡先）。展示の PC の `.env` に `MET_NORWAY_USER_AGENT` を書く
- [ ] お知らせのメーリングリスト（api-users）か RSS を購読する
- [ ] キャプションの出典の文言を、社内・クライアントと決める（[jma-data.md](jma-data.md) 9 章の例と合わせる）
- [ ] 出典のくわしい決まり（Licensing and crediting のページ）を読む
