// room モードを WebGL2（three.js）で描く。シェーダーは GLSL。
// 同じ計算の WebGPU 版は src/room/gpu.ts（WGSL）。どちらも src/room/core.ts が決めた値で描く
import { GpuTimer } from '../gpu-timer.ts';
import { EmptyTargetCache, ROOM_PASSES, type RoomPerfReport } from './perf.ts';
import * as THREE from 'three';
import { GLSL_SIMPLEX3, glPass } from '../scenes/shader.ts';
import type { SceneInstance } from '../scenes/types.ts';
import { CAUSTIC_FACES, CAUSTIC_SIZE, FLOOR_ALBEDO, POOL_ALBEDO, SCREEN_ALBEDO, SCREEN_IMAGE, WALL_ALBEDO, type RoomCore, type RoomFrame, CURTAIN_DIV, shapeVariant } from './core.ts';
import { MAX_BLOBS, MAX_PRISMS, MAX_SHIM_COLORS, MAX_SHIM_PALETTE, MAX_SPOTS, MAX_TEX_PARTS, TEX_SURFACES, type RoomScreenImage } from './model.ts';
import { MAX_FILLETS, MAX_ROOM_PRIMS } from './step.ts';
import { MAX_SHELL_COLUMNS, MAX_SHELL_HOLES } from './step-shell.ts';
import { SKY_H, SKY_W, skyData } from './sky.ts';
import { TEX_SIZE } from './textures.ts';
import { WATER_ABSORPTION, WATER_GLSL, WATER_IOR } from './water.ts';
import { MODEL_TEX_SIZE } from './model-load.ts';

const f3 = (n: number): string => n.toFixed(4);

const vert = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// ---- 全段階で共通の部分：部屋・窓・太陽・空・水面、カメラの光線 ----
const common = /* glsl */ `
precision highp float;
precision highp int;
uniform vec2 uRes;
uniform mat4 uProjInv;
uniform mat4 uCamWorld;
uniform vec3 uCamPos;
uniform vec3 uRoomMin;
uniform vec3 uRoomMax;
uniform int uWinFace;        // 窓のある面：0 = 右の壁（+x）、1 = 左の壁（-x）、2 = 天井（+y）
uniform vec4 uWinRect;       // 窓の範囲（面上の座標 u0, u1, v0, v1）。壁は (z, y)、天井は (x, z)
uniform float uWin2On;       // 2 つ目の窓（天窓）があるか。天窓＋左の窓のとき 1（1 つ目は左の壁）
uniform vec4 uWin2Rect;      // 2 つ目の窓（天窓）の範囲 (x0, x1, z0, z1)
uniform vec3 uSunDir;        // 太陽のある方向
uniform float uSunSinR;      // 太陽の見かけの半径の sin
uniform vec3 uSunE;          // 直射日光の強さ（光に垂直な面での放射照度）
uniform vec3 uSkyTop;
uniform vec3 uSkyBottom;
uniform vec3 uViewSkyTop;    // 見える空（画面に出す段階だけ）。「選んだ色のまま」でなければ uSkyTop と同じ
uniform vec3 uViewSkyBottom;
uniform vec3 uGround;
uniform vec4 uScreenRect;    // スクリーン面（奥の壁の x0, x1, y0, y1）
uniform int uScreenArea;     // スクリーン面を壁と分けて示す（0 なら、ただの壁として扱う）
uniform int uSeaOn;          // 窓の外に海を描く
uniform float uSeaY;         // 窓の外の水面の高さ
uniform vec3 uSeaBody;       // 水の中から出てくる光（水の色）
uniform float uSeaHaze;      // 海が空気でかすむ距離（m）
uniform float uSeaHorizon;   // 水平線：0 = 平らな海、1 = 地球の丸みと遠くの波の傾きを入れる
uniform vec2 uSeaLook;       // 海面の細かい粗さ（傾きの 2 乗平均）・波の山が透ける強さ
uniform float uPixAngle;     // 1 画素が見込む角度（ラジアン）
uniform vec3 uSeaGlintDir;   // 海に映すきらめきの光の向き（昼は太陽、夜は海に映す月）
uniform vec3 uSeaGlintE;     // その光の強さ
uniform vec3 uMoonDisk;      // 窓から見える月：描くか（1 = 描く）・見かけの半径の sin・満ち欠けの形を描くか
uniform vec3 uMoonDiskL;     // 月の円盤の明るさ（放射輝度）
uniform vec3 uMoonSunDir;    // 太陽のある方向（月の満ち欠けの形を決める。夜は地平線の下）
uniform vec4 uStars;         // 星空：見え方（0 = 描かない）・立方体の 1 面の区切りの数・またたきの強さ・時刻（秒）
uniform vec3 uStarL;         // いちばん明るい星の明るさ
uniform vec3 uStarX;         // 赤道座標の軸（赤経 0°・赤経 90°・天の北極）の、部屋の座標での向き
uniform vec3 uStarY;
uniform vec3 uStarZ;
uniform vec4 uStarC;         // 本物の星の並びで描くか・星座の線の濃さ・天の川の明るさ・計算で作った暗い星の明るさ
uniform highp sampler2D uSkyTex; // 星空の画像（src/room/sky.ts：赤経・赤緯の地図＋星の表）
uniform float uGlassMask;    // ガラスの壁の面（ビット：1 = +x 右、2 = −x 左、4 = 天井、16 = 手前、32 = 奥）
uniform float uOpenMask;     // 窓（壁いっぱいの穴）にする面のうち、1 つ目・2 つ目の窓で表せないもの（ビットは uGlassMask と同じ。左右の壁を両方窓にしたときなど）
// ガラスの仕様は面ごと（面の番号で引く。0 = 右、1 = 左、2 = 天井、4 = 手前、5 = 奥。3（床）は使わない）
uniform vec3 uGlassWaveA[6]; // 表面の形（0 平ら・1 波打ち・2 うねり・3 リブ）・模様の大きさ（m）・深さ（m）
uniform vec3 uGlassWaveB[6]; // 虹の強さ（色ごとの屈折率の差の倍率。0 で虹なし）・光が集まり切る距離 ×（n−1）の上限（これより遠くでは網目がそれ以上折り重ならない）・（使わない）
uniform vec3 uGlassTintF[6]; // ガラスを真正面から通る光の割合（色ごと。ガラスの種類と色）
uniform int uPoolOn;         // 床の水盤
uniform float uPoolDepth;    // 水盤の深さ
uniform vec4 uPoolRect;      // 水盤のくぼみの壁（x0, x1, z0, z1）。STEP の床の穴のときだけ。四角い部屋では遠くに置いて当たらない
uniform float uObjOn;        // 1 = 水盤の魚・植物を描く（画面に出す段階の前に描いた画像を読む）
uniform float uObjDepth;     // 水の中の物の深さの目安（m。波で揺れて見える分のずれに使う）
uniform float uFishOn;       // 1 = 水盤に魚がいる（src/room/fish.ts。はねた所の波紋）
uniform vec4 uFishSwim;      // 尾を振る位相（rad）・振れ幅の倍率
uniform vec4 uFishArea;      // 魚・植物の影の画像が覆う水盤の四角（x0, x1, z0, z1）
uniform vec4 uFishRip0;      // 水しぶきの波紋（x, z, 起きてからの秒数（負ならなし）, 強さ）
uniform vec4 uFishRip1;
uniform int uCloudOn;        // 窓の外の空に雲
uniform int uCloudShadow;    // 雲が日差しをさえぎる
uniform float uCloudY;       // 雲の高さ（m）
uniform float uCloudScale;   // 1 / 雲のかたまりの大きさ（1/m）
uniform float uCloudAmount, uCloudContrast, uCloudOpacity;
uniform vec2 uCloudGroup;    // 雲の群れ方：まだら（雲の多い所・晴れ間の多い所）・かたまり（1 つずつ分かれた塊）（0〜1）
uniform float uCirrusW;      // 高い所の筋雲の筋の太さ（0 = 細い・1 = 太い）
uniform vec3 uCloudPerf;    // 雲を軽くする切り替え：x = 半分の解像度で求める、y = 簡単な立体の回数を減らす、z = 使わない群れ方を飛ばす
uniform float uCloudDiv;    // 雲を小さい解像度で求める画像の縮め方（縦横 1/n）
uniform float uCloudMode;    // 窓越しに見える空の雲の描き方（0 = 2D、1 = 光のふり、2 = 粒、3 = ボリューム、4 = ボリューム＋多重散乱）
uniform vec4 uCloudVol;      // 雲の層の厚さ（m）・ボリュームの歩数・細かい模様の強さ
uniform float uGlintCloud;   // 海・水盤に映るきらめきを雲で弱める度合い（0 で弱めない）
uniform float uSunDiskOn;    // 窓・ガラス越しに直接見える太陽の円盤を描くか（昼だけ 1）
uniform float uDebugView;    // 構造を見る（デバッグ）：0 = 使わない、1 = ガラスに映る視線の行き先、2 = 窓・ガラスを通る視線の行き先
uniform vec3 uCloudOffA, uCloudOffB;  // 雲の流れ（xy）と形の変化（z）。B は巻き戻した後の同じ動き
uniform float uCloudBlend;
const int MAX_PRISMS = ${MAX_PRISMS};
uniform float uPrismOn;      // プリズム（虹色の光）
uniform float uPrismPattern; // 出し方：0 = 日だまりの中に虹の筋、1 = 窓に吊るプリズム、2 = 窓をプリズムの板で覆う、3 = 日差しの先の虹の筋、4 = 波のプリズム
uniform float uPrismPhase;   // 動き（筋の揺れ）の進み
uniform float uStreakAmount, uStreakLen, uStreakAngle; // 虹の筋：多さ・長さ（m）・向き（ラジアン）
uniform float uPanelRidge;   // プリズムの板の稜の向き（ラジアン）
uniform float uPrismCount;   // 吊っているプリズムの数
uniform vec3 uPrismPos[MAX_PRISMS];   // プリズムの位置
uniform vec3 uPrismAxis[MAX_PRISMS];  // プリズムの稜の向き（水平）
uniform float uPrismStrength, uPrismSize;
uniform float uPrismDev, uPrismDisp;  // 光が曲がる角度・赤と紫の差（ラジアン）
uniform float uPrismVivid;            // 日なたに落ちた虹の色を際立たせる割合（0〜1）
uniform float uPrismFacets;           // 1 つのプリズムから出る虹の数（面の数、1〜4）
uniform float uPrismFadeM;   // 日なたと影の境目・面の縁で、色のずれを消していく幅（m）
// E・F・G の縁の見え方：Edge = (色の帯の幅, ぼかしの幅, 外へ広がる光の明るさ, 外へ広がる幅)、Look = (色の濃さ, 外へ広がる光の色合い)
uniform float uWaveOn;       // E：波のプリズム
uniform vec4 uWaveEdge;
uniform vec2 uWaveLook;
uniform vec3 uWaveShape;     // E：縁が揺れる大きさ（m）・波の長さ（m）・波の進み（ラジアン）
uniform float uOrgOn;        // F：有機的な日だまりの縁
uniform vec4 uOrgEdge;
uniform vec2 uOrgLook;
uniform vec4 uOrgShape;      // F：縁が揺れる大きさ（m）・模様の大きさ（m）・形の変化の進み・内側の淡い色
uniform float uShimOn;       // H：水のきらめきを重ねる強さ（0 = 出さない）
uniform float uCurtOn;       // I：光のカーテン（1 = 出す）
uniform vec4 uCurtShape;     // I：すき間の幅（m）・細長さ・しきい値・縁のやわらかさ
uniform vec4 uCurtLook;      // I：空気の中の筋の濃さ・前に散る度合い（g）・カーテンの外の日差し・形の変化の進み
uniform float uCurtFuse;     // I：H と融合（0 = しない、1 = カーテン主体、2 = H 主体：面に影を出さない）
uniform vec4 uCurtSrc;       // I：光の出どころ（x：0 = 日差し（太陽・月）、1 = 真上の別の光）・y：真上の光が天井・壁をすり抜ける（1）か窓・ガラスを通る所だけ（0）・zw：真上の光のときの、すき間を伸ばす向きに垂直な向き
uniform vec3 uCurtE;         // I：真上の光の明るさと色
uniform vec4 uCross;         // I：日差しと交わる所を強める（1 = する）・色の鮮やかさ・瞬く点の量・瞬きの時刻（秒）
uniform float uCurtDiv;      // I：光のカーテンの筋を求める画像の縮め方（縦横 1/n）
uniform vec4 uCurtTop;       // I：真上の光のとき、カーテンの上端の高さ（部屋の座標）・左右の揺れ幅（m）・揺れの進み・形（0 = 細長いすき間、1 = H の網目に沿う）
uniform vec4 uShimShape;     // H：網目の大きさ（m）・線の太さ・ゆがみ・形の変化の進み
uniform vec4 uShimLook;      // H：線のない所の明るさ・線の明るさ・虹のずれ・膜の虹色の濃さ
uniform vec4 uShimColor;     // H：線の縁の色の数・虹の色の範囲の始め・終わり・色の濃さ
uniform float uShimSurface;  // H：1 = 網目を面そのものに置く（大きさが変わらない）
uniform float uShimPalN;     // H：選んだ色の数（0 = 虹の色の範囲を使う）
const int MAX_SHIM_COLORS = ${MAX_SHIM_COLORS};
const int MAX_SHIM_PALETTE = ${MAX_SHIM_PALETTE};
uniform vec3 uShimPal[MAX_SHIM_PALETTE];
uniform vec3 uShimLineCol;   // H：線の色合い（明るさ 1）
uniform vec3 uShimBaseCol;   // H：線のない所の色合い（明るさ 1）
const int MAX_BLOBS = ${MAX_BLOBS};
uniform float uBlobCount;    // G：虹のしみの数（0 = 出さない）
uniform vec3 uBlobPos[MAX_BLOBS];
uniform vec3 uBlobAxis[MAX_BLOBS];
uniform vec4 uBlobEdge;
uniform vec2 uBlobLook;
uniform vec4 uBlobShape;     // G：形の崩れ方・形の変化の進み・内側の淡い色
uniform vec4 uBlobBeam;      // G：半径（m、窓の所）・大きくなる割合・曲がる角度（ラジアン）・明るさ
uniform float uBeamBlur;     // D：光の束が進むにつれて太くなる割合（m/m）
uniform float uPrismCaus;    // 水の光の揺らぎの虹色のにじみの幅（m、0 = にじませない）
uniform int uScreenOn;       // スクリーンに映像を映す
uniform sampler2D uScreenTex;
uniform float uScreenGain;
uniform vec2 uScreenOut;     // 映像の出力の明るさの範囲（下限・上限）
const int MAX_SPOTS = ${MAX_SPOTS};
uniform float uSpotCount;            // 点いている鑑賞者の頭上のスポットライトの台数（0 = 消えている）
uniform vec3 uSpotPos[MAX_SPOTS];    // ライトの位置
uniform vec3 uSpotDir[MAX_SPOTS];    // ライトの向き
uniform vec3 uSpotI[MAX_SPOTS];      // 光度（色 × 強さ × 点き具合）
uniform vec2 uSpotCos[MAX_SPOTS];    // 円すいの縁の cos（外側・内側）
uniform float uSpotR;                // 器具の大きさ（球の半径）
uniform float uSpotLampOn;           // 器具を描くか（0 = 描かない。照らす光は変わらない）
uniform vec3 uAmbL;                  // 全体照明：天井の光る面の明るさ（放射輝度。0 = 消えている）
uniform vec4 uAmbRect;               // 全体照明：光る面の範囲（x0, x1, z0, z1。高さは天井）
uniform float uAmbPanelOn;           // 全体照明：光る面そのものを描くか（0 = 描かない。照らす光は変わらない）
uniform float uLhOn;                 // 灯台の光：点き具合（0 = 消えている）
uniform vec3 uLhPos;                 // 灯火の位置
uniform vec4 uLhAxis;                // 帯の向き（ラジアン）・帯の本数・広がりの半分の tan・明るさの広がり（ガウスの幅、ラジアン）
uniform vec3 uLhI;                   // 光度（距離² で割ると放射照度）
uniform vec4 uLhLook;                // 空気の散乱の強さ・灯火のにじみ・もやで見える距離
// 読み込んだ部屋の形（STEP。src/room/step.ts）の面。uPrimCount が 0 なら四角い部屋
const int MAX_ROOM_PRIMS = ${MAX_ROOM_PRIMS};
uniform float uPrimCount;
uniform vec3 uPrimO[MAX_ROOM_PRIMS];    // 面の角
uniform vec3 uPrimU[MAX_ROOM_PRIMS];    // 面の 2 辺（平行四辺形。三角形なら角と 2 辺の先の 3 点）
uniform vec3 uPrimV[MAX_ROOM_PRIMS];
uniform vec3 uPrimInfo[MAX_ROOM_PRIMS]; // x = 面の番号（0〜5 = 外枠の面、8〜13 = 部屋の中の物（8 + 向き）、16 + i = 向きを面ごとに持つ面）、y = 三角形か（1 の位）と向きの出し方（2 で割った値。src/room/core.ts の setMesh）、z = 1 なら軸にそった長方形（uPrimO・uPrimU が両端の角）
uniform vec3 uPrimN[MAX_ROOM_PRIMS];    // 丸みの面を分けた面：丸みの中心（円柱面は軸の上の点、ドーナツ形の面は細い円の中心）
uniform vec3 uPrimBoxMin, uPrimBoxMax; // 面をまとめて囲む直方体
// 式で描く丸み（src/room/step.ts の analyticShapes。src/room/core.ts の setMesh）。面の番号は、角の丸み 1024 + 8j + 向き、窓枠の板 1056 + 向き、窓枠の開口の内側 1064 + 向き
const int MAX_FILLETS = ${MAX_FILLETS};
uniform float uFilletCount;
uniform float uFilletOpen; // 窓にする角の丸み（ビット：j 番目）
uniform vec4 uBandF;       // 窓の帯の窓枠の穴（ガラスの入る所）：手前の端 z・下の高さ・上の高さ
uniform vec4 uSurfGain;    // 反射する光の倍率：壁・床・天井の反射率、日だまり（直射日光）
uniform vec4 uLightGain;   // 反射する光の倍率：照り返し、水面の映り込み、水を通して見える底、色のついた光の色の濃さ
uniform vec4 uBandR;       // 窓の帯の手前の端の角の丸み：上の角の半径・下の角の半径
uniform vec4 uBand;        // 窓の帯：（使わない）・手前の端 z・下の高さ・上の高さ（src/room/step-band.ts）
uniform vec3 uFilletC[MAX_FILLETS]; // 円柱の軸の上の点
uniform vec3 uFilletR[MAX_FILLETS]; // 半径・軸の向きの範囲
uniform vec3 uFilletS[MAX_FILLETS]; // 軸の番号・丸みのある側・面の向きの番号
uniform float uFrameOn;
uniform vec3 uFrameAx;   // 板に垂直な軸の番号・部屋の内側の向き・面の向きの番号
uniform vec3 uFrameZ;    // 板の部屋側の面の位置・奥の外枠の面の位置
uniform vec4 uFrameRect; // 開口の範囲 u0, u1, v0, v1
uniform vec4 uFrameRad;  // 開口の角の丸みの半径 u0v0, u1v0, u0v1, u1v1
uniform vec3 uFilletA[MAX_FILLETS], uFilletB[MAX_FILLETS], uFilletD[MAX_FILLETS]; // 軸の向きと、軸でない 2 つの向き（丸みのある側が +）
uniform vec3 uFrameK, uFrameU, uFrameV; // 板に垂直な軸・u・v の向き
// 曲面の部屋（src/room/step-shell.ts）。平面の形 |x/a|^n + |z/b|^n = 1 の壁と、多項式の高さの天井
uniform vec4 uShellP;        // a・b・n・奥の壁の範囲（|x| ≤ これ）
uniform vec4 uShellQ;        // 横の開口の上の梁の下の高さ・窓の x の半幅・窓の下の高さ・天井の穴の数
uniform vec4 uShellC[3];     // 天井の高さの係数：y = Σ uShellC[i][j] · (x/a)^(2i) · (−z/b)^j
uniform vec4 uShellHW;       // 天井の穴の x の半幅（3 つ）・柱の数
uniform vec4 uShellHole[${MAX_SHELL_HOLES * 8}]; // 天井の穴 k：輪郭の所ごとの z の奥側（8k〜8k+3）・手前側（8k+4〜8k+7）
uniform vec4 uShellWin[4];   // 窓の輪郭の所ごとの上の高さ
uniform vec4 uShellCol[${MAX_SHELL_COLUMNS}];  // 柱：側（+1 = +x）・平面の形の角度の範囲
uniform vec4 uShellColS[${MAX_SHELL_COLUMNS}]; // 柱の弓なり：内側の面の s = x + y·高さ + z·高さ²、w = 柱の奥行き（s の差）
uniform vec4 uShellT;        // 部材の厚み：天井の板の厚さ・（使わない）・（使わない）・奥の壁の外側の s（s は平面の形の大きさ。壁の内側の面で 1）
uniform vec4 uShellIt;       // ループの回数：（使わない 2 つ）・穴と窓の縁を探す点の最大（8）・縁を詰める 2 分法（8）。uniform にして、コンパイラーがループを展開しないようにする（WebGL2 でシェーダーが大きくなりすぎるため）
uniform vec4 uShellBeam;     // 梁の内側と外側の s
uniform vec4 uShellBoxLo;    // 建物全体を囲む箱の小さい角（部屋の外から見るとき）
uniform vec4 uShellBoxHi;    // 同じく大きい角・w = 部材を探す回数
// 面に貼る画像（面のまとまりごと：0〜5 = 面の向き、6 = 部屋の中の物）。src/room/textures.ts
uniform float uTexOn;
uniform vec3 uTexA[${TEX_SURFACES.length + MAX_TEX_PARTS}];       // 画像の束の何枚目か（−1 = 貼らない）・1 / 画像の幅（m）・1 / 画像の高さ（m）。7 番目からは STEP の部品ごと
uniform vec3 uTexB[${TEX_SURFACES.length + MAX_TEX_PARTS}];       // 明るさの倍率
uniform vec4 uPartA, uPartB, uPartF; // 面ごとの STEP の部品の番号 + 1（src/room/core.ts の setMesh）
uniform highp sampler2DArray uTexArr;

const float PI = 3.14159265358979;
const float EARTH_R = 6371000.0; // 地球の半径（m）
const float EPS = 1e-4;
const float IOR = ${WATER_IOR.toFixed(3)};
const vec3 WATER_ABS = vec3(${WATER_ABSORPTION.map(f3).join(', ')});
const vec3 OUTSIDE = vec3(0.02); // 部屋の外（カメラが外にあり、部屋に当たらない方向）

${WATER_GLSL}

// ---- 水盤と窓の外の海をつなぐ（src/room/gpu.ts と同じ）----
uniform float uPoolSea;      // 水盤と海のつなぎ方：0 = つながない、1 = ガラスで仕切る、2 = 壁の下が開いている
uniform float uPoolSeaMask;  // 水盤が海とつながる面（ビットは uGlassMask と同じ）
uniform float uPoolSeaReach; // 海の波が部屋に入る距離（m）
// 壁の下が開いているとき：海とつながる面までの距離から、海の波が入る割合（0〜1）。遠いほど静まる
float poolSeaInflow(vec2 p) {
  if (uPoolSea < 1.5) return 0.0;
  int m = int(uPoolSeaMask + 0.5);
  float dm = 1e9;
  // 窓の帯の部屋（64）：横は帯の手前の端（z = uBand.y）より奥だけがつながる（src/room/gpu.ts と同じ）
  float dz = (m & 64) != 0 ? max(p.y - uBand.y, 0.0) : 0.0;
  if ((m & 1) != 0) dm = min(dm, length(vec2(uRoomMax.x - p.x, dz)));
  if ((m & 2) != 0) dm = min(dm, length(vec2(p.x - uRoomMin.x, dz)));
  if ((m & 16) != 0) dm = min(dm, uRoomMax.z - p.y);
  if ((m & 32) != 0) dm = min(dm, p.y - uRoomMin.z);
  return exp(-max(dm, 0.0) / uPoolSeaReach);
}
// 魚がはねた所から広がる波紋（src/room/gpu.ts と同じ）。vec3(高さ, dh/dx, dh/dz)。輪は広がりながら弱まる
vec3 fishRippleOne(vec2 p, vec4 r) {
  if (r.z < 0.0 || r.w <= 0.0) return vec3(0.0);
  vec2 d = p - r.xy;
  float dist = length(d);
  float R = 0.1 + 0.32 * r.z;  // 輪の半径（m）
  float w = 0.05 + 0.04 * r.z; // 輪の幅（m）
  float x = dist - R;
  float env = exp(-x * x / (w * w));
  if (env < 1e-4) return vec3(0.0);
  float k = 6.2832 / 0.06;     // 波長 6cm
  float a = 0.004 * r.w * exp(-0.5 * r.z) / (1.0 + 4.0 * R);
  float dh = a * env * (-2.0 * x / (w * w) * cos(k * x) - k * sin(k * x));
  vec2 dir = d / max(dist, 1e-4);
  return vec3(a * env * cos(k * x), dh * dir.x, dh * dir.y);
}
vec3 fishRipple(vec2 p) {
  if (uFishOn < 0.5) return vec3(0.0);
  return fishRippleOne(p, uFishRip0) + fishRippleOne(p, uFishRip1);
}
// 水盤の波（高さ・x・z の傾き）。壁の下が開いているときは、つながる面に近いほど海の波にする
vec3 poolSurface(vec2 p) {
  float k = poolSeaInflow(p);
  if (k < 1e-3) return poolWave(p) + fishRipple(p);
  return mix(poolWave(p), seaSurface(p, 0.0).xyz, k) + fishRipple(p);
}
// 水の中を o から向き d に進む光線が、海とつながる面を抜けるまでの距離（抜けなければ 1e9）と、その面
float poolSeaWall(vec3 o, vec3 d, out int face) {
  int m = int(uPoolSeaMask + 0.5);
  float r = 1e9;
  face = -1;
  if (uPoolSea < 0.5) return r;
  // 窓の帯の部屋（64）：横は帯の手前の端より奥で抜けるときだけ。ガラスの色は帯（奥）のもの（src/room/gpu.ts と同じ）
  bool bd = (m & 64) != 0;
  float bz = bd ? uBand.y : 1e9;
  if ((m & 1) != 0 && d.x > 1e-6) { float t = (uRoomMax.x - o.x) / d.x; if (t < r && o.z + d.z * t < bz) { r = t; face = bd ? 5 : 0; } }
  if ((m & 2) != 0 && d.x < -1e-6) { float t = (uRoomMin.x - o.x) / d.x; if (t < r && o.z + d.z * t < bz) { r = t; face = bd ? 5 : 1; } }
  if ((m & 16) != 0 && d.z > 1e-6) { float t = (uRoomMax.z - o.z) / d.z; if (t < r) { r = t; face = 4; } }
  if ((m & 32) != 0 && d.z < -1e-6) { float t = (uRoomMin.z - o.z) / d.z; if (t < r) { r = t; face = 5; } }
  return r;
}

// n を軸にした正規直交基底
void basis(vec3 n, out vec3 t, out vec3 b) {
  float s = n.z >= 0.0 ? 1.0 : -1.0;
  float a = -1.0 / (s + n.z);
  float c = n.x * n.y * a;
  t = vec3(1.0 + s * n.x * n.x * a, s * c, -s * n.x);
  b = vec3(c, s + n.y * n.y * a, -n.y);
}

vec3 safeDir(vec3 d) {
  return vec3(abs(d.x) < 1e-8 ? 1e-8 : d.x, abs(d.y) < 1e-8 ? 1e-8 : d.y, abs(d.z) < 1e-8 ? 1e-8 : d.z);
}

// 読み込んだ部屋の形の面のうち、距離 t より手前で光線が当たる面。当たれば、その面の番号と距離にする
float meshExit(vec3 o, vec3 d, float t, inout int face) {
  // 面をまとめて囲む直方体を、光線が距離 t までに通らなければ、どの面にも当たらない
  vec3 id = 1.0 / safeDir(d);
  vec3 t0 = (uPrimBoxMin - o) * id, t1 = (uPrimBoxMax - o) * id;
  vec3 tn = min(t0, t1), tf = max(t0, t1);
  if (max(max(tn.x, tn.y), max(tn.z, 0.0)) > min(min(tf.x, tf.y), min(tf.z, t))) return t;
  for (int i = 0; i < MAX_ROOM_PRIMS; i++) {
    if (float(i) >= uPrimCount) break;
    vec3 info = uPrimInfo[i];
    if (info.z > 0.5) {
      // 軸にそった長方形：厚さ 0 の直方体（uPrimO・uPrimU が両端の角）に入る所
      vec3 a0 = (uPrimO[i] - o) * id, a1 = (uPrimU[i] - o) * id;
      vec3 n0 = min(a0, a1), f0 = max(a0, a1);
      float ta = max(max(n0.x, n0.y), n0.z);
      if (ta <= min(min(f0.x, f0.y), f0.z) && ta > 1e-5 && ta < t) { t = ta; face = int(info.x + 0.5); }
      continue;
    }
    vec3 e1 = uPrimU[i], e2 = uPrimV[i];
    vec3 pv = cross(d, e2);
    float det = dot(e1, pv);
    if (abs(det) < 1e-12) continue;
    float inv = 1.0 / det;
    vec3 s = o - uPrimO[i];
    float a = dot(s, pv) * inv;
    if (a < 0.0 || a > 1.0) continue;
    vec3 qv = cross(s, e1);
    float b = dot(d, qv) * inv;
    if (b < 0.0 || b > 1.0 || ((int(info.y + 0.5) & 1) == 1 && a + b > 1.0)) continue;
    float ti = dot(e2, qv) * inv;
    if (ti > 1e-5 && ti < t) { t = ti; face = int(uPrimInfo[i].x + 0.5); }
  }
  return t;
}

// ---- 式で描く丸み ----
// 窓枠の開口（角の丸い四角）の、点 q（u, v）がある角の丸みの中心と半径。q が角の丸みの範囲（角の正方形）になければ false
bool rrCorner(vec2 q, out vec2 c, out float r) {
  vec4 R = uFrameRect;
  bool hu = q.x > (R.x + R.y) * 0.5;
  float rt = hu ? uFrameRad.w : uFrameRad.z, rb = hu ? uFrameRad.y : uFrameRad.x;
  if (q.y > R.w - rt) { r = rt; c = vec2(hu ? R.y - r : R.x + r, R.w - r); }
  else if (q.y < R.z + rb) { r = rb; c = vec2(hu ? R.y - r : R.x + r, R.z + r); }
  else { r = 0.0; c = vec2(0.0); return false; }
  return r > 0.0 && (hu ? q.x > c.x : q.x < c.x);
}
// 点 q（u, v）が開口の中か
bool inRR(vec2 q) {
  vec4 R = uFrameRect;
  if (q.x < R.x || q.x > R.y || q.y < R.z || q.y > R.w) return false;
  vec2 c; float r;
  return !rrCorner(q, c, r) || length(q - c) <= r;
}
// 開口の中の点 p（u, v）から向き d（u, v。3 次元の向きの成分のまま）に進んで、開口の縁に出るまでの距離。
// 四角の縁に出る所が角の正方形の中なら、その角の丸みの円から出る所
float rrExit(vec2 p, vec2 d) {
  vec4 R = uFrameRect;
  float tu = d.x > 1e-9 ? (R.y - p.x) / d.x : d.x < -1e-9 ? (R.x - p.x) / d.x : 1e9;
  float tv = d.y > 1e-9 ? (R.w - p.y) / d.y : d.y < -1e-9 ? (R.z - p.y) / d.y : 1e9;
  float t = min(tu, tv);
  if (t >= 1e9) return 1e9;
  vec2 c; float r;
  if (!rrCorner(p + d * t, c, r)) return t;
  vec2 m = p - c;
  float a = dot(d, d), b = dot(m, d), cc = dot(m, m) - r * r;
  float disc = b * b - a * cc;
  return disc < 0.0 ? t : (-b + sqrt(disc)) / a;
}
// 角の丸み・窓枠のうち、距離 t より手前で光線が当たるもの。当たれば、その面の番号と距離にする
float analyticExit(vec3 o, vec3 d, float t, inout int face) {
  for (int j = 0; j < MAX_FILLETS; j++) {
    if (float(j) >= uFilletCount) break;
    vec3 RR = uFilletR[j], eb = uFilletB[j], ec = uFilletD[j];
    vec3 oc = o - uFilletC[j];
    // 軸に垂直な面に写した、円の中心から見た位置と向き（丸みのある側が +）
    vec2 m = vec2(dot(oc, eb), dot(oc, ec));
    vec2 dd = vec2(dot(d, eb), dot(d, ec));
    float A = dot(dd, dd);
    if (A < 1e-12) continue;
    float B = dot(m, dd), disc = B * B - A * (dot(m, m) - RR.x * RR.x);
    if (disc < 0.0) continue;
    // 部屋は円柱の内側なので、円から出る所（大きい方の解）
    float th = (-B + sqrt(disc)) / A;
    if (th <= 1e-5 || th >= t) continue;
    vec2 h = m + dd * th;
    float ha = dot(o + d * th, uFilletA[j]);
    if (h.x <= 0.0 || h.y <= 0.0 || ha < RR.y || ha > RR.z) continue;
    t = th;
    face = 1024 + 8 * j + int(uFilletS[j].z + 0.5);
  }
  if (uFrameOn > 0.5) {
    float sg = uFrameAx.y, zf = uFrameZ.x, zb = uFrameZ.y;
    int fdir = int(uFrameAx.z + 0.5);
    float pk = dot(o, uFrameK), dk = dot(d, uFrameK);
    vec2 pq = vec2(dot(o, uFrameU), dot(o, uFrameV)), dq = vec2(dot(d, uFrameU), dot(d, uFrameV));
    float t0 = 0.0;
    if ((pk - zf) * sg > 0.0) {
      // 部屋の側から：板の面に着いた所が開口の外なら板、中なら開口の中を進む
      if (dk * sg >= 0.0) return t;
      float tf = (zf - pk) / dk;
      if (tf >= t) return t;
      vec2 q = pq + dq * tf;
      if (!inRR(q)) {
        if (tf > 1e-5) { t = tf; face = 1056 + fdir; }
        return t;
      }
      pq = q;
      pk = zf;
      t0 = tf;
    }
    float te = rrExit(pq, dq);
    float zz = pk + dk * te;
    if ((zz - zb) * sg > 0.0 && (zz - zf) * sg <= 0.0 && t0 + te > 1e-5 && t0 + te < t) { t = t0 + te; face = 1064 + fdir; }
  }
  return t;
}

// カメラの光線を追っている間だけ true（部材の縁を細かく求める）
bool gPrecise = false;
// ---- 曲面の部屋（式で描く）----
// 面の番号：壁は 1088 + 向き（奥の壁 5・横は +x 側 0 / −x 側 1）、天井は 1098（向き 2）。開口の所で部材の厚みに当たったときは、それに 16 を足す（1104〜。開口ではない）
// #shell
// 平面の形の式（内側で負）
// pow(0, n) は GPU によって数でない値（NaN）になり、x = 0・z = 0 の所で計算が抜ける（奥の窓の縁の真ん中に縦の筋が出た）。0 にしないよう 1e-6 で止める
float shellSe(vec2 q) {
  vec2 r = max(abs(q) / uShellP.xy, vec2(1e-6));
  return pow(r.x, uShellP.z) + pow(r.y, uShellP.z) - 1.0;
}
// 天井の高さ（x, z）と、その傾き（∂y/∂x, ∂y/∂z）
float shellCeil(vec2 q, out vec2 g) {
  float xa = q.x / uShellP.x, zb = max(-q.y, 0.0) / uShellP.y;
  vec4 zj = vec4(1.0, zb, zb * zb, zb * zb * zb), dz = vec4(0.0, 1.0, 2.0 * zb, 3.0 * zb * zb) / -uShellP.y;
  float x2 = xa * xa;
  vec3 xi = vec3(1.0, x2, x2 * x2), dx = vec3(0.0, 2.0 * xa, 4.0 * x2 * xa) / uShellP.x;
  float h = 0.0;
  g = vec2(0.0);
  for (int i = 0; i < 3; i++) {
    h += xi[i] * dot(uShellC[i], zj);
    g += vec2(dx[i] * dot(uShellC[i], zj), xi[i] * dot(uShellC[i], dz));
  }
  return h;
}
// 輪郭（16 か所の値。base は vec4 の何番目から）を |x| = u で読む。輪郭の所は u = hw · sin(π/2 · k / 15)
float shellProfile(int which, int base, float u, float hw) {
  float s = asin(clamp(u / hw, 0.0, 1.0)) * (30.0 / PI);
  s = s >= 0.0 ? s : 0.0; // 位置が数でない（NaN）とき：配列の外を読まない（WebGL2 では GPU が止まる）
  int i = clamp(int(s), 0, 14);
  float f = s - float(i);
  int j = i + 1;
  float a = which == 0 ? uShellHole[base + (i >> 2)][i & 3] : uShellWin[i >> 2][i & 3];
  float b = which == 0 ? uShellHole[base + (j >> 2)][j & 3] : uShellWin[j >> 2][j & 3];
  return mix(a, b, f);
}
// 柱 k の内側の面の s（高さ y で。柱は外へ弓なりに曲がる）
float shellBow(int k, float y) { vec4 c = uShellColS[k]; return max(1.0, c.x + y * (c.y + y * c.z)); }
// p（平面の形の大きさ s の所）が柱の中か。中なら柱の番号、外なら −1
int shellColumnAt(vec3 p, float s) {
  float side = p.x > 0.0 ? 1.0 : -1.0, th = atan(-p.z / uShellP.y, abs(p.x) / uShellP.x);
  for (int k = 0; k < int(uShellHW.w); k++) {
    vec4 c = uShellCol[k];
    if (c.x != side || th < c.y || th > c.z) continue;
    float si = shellBow(k, p.y);
    if (s >= si - 1e-3 && s <= si + uShellColS[k].w) return k;
  }
  return -1;
}
// 天井の穴の中か（正で穴の中。値は輪郭までのおおよその距離、m）
float shellHoleF(vec2 q) {
  float u = abs(q.x), f = -1e3;
  for (int k = 0; k < int(uShellQ.w); k++) {
    float hw = uShellHW[k];
    if (u > hw) { f = max(f, hw - u); continue; }
    f = max(f, min(hw - u, min(q.y - shellProfile(0, 8 * k, u, hw), shellProfile(0, 8 * k + 4, u, hw) - q.y)));
  }
  return f;
}
// 奥の壁の窓の中か（q = (x, y)。正で窓の中）
float shellWinF(vec2 q) {
  float u = abs(q.x), hw = uShellQ.y;
  if (hw < 0.0) return -1e3;
  return min(hw - u, min(q.y - uShellQ.z, shellProfile(1, 0, min(u, hw), hw) - q.y));
}
// 平面の形の大きさ s（壁の内側の面で 1）と、その傾き
float shellS(vec2 q) { return pow(max(shellSe(q) + 1.0, 0.0), 1.0 / uShellP.z); }
vec2 shellSGrad(vec2 q, float s) {
  vec2 r = max(abs(q) / uShellP.xy, vec2(1e-6));
  float n1 = uShellP.z - 1.0;
  return vec2(pow(r.x, n1) / uShellP.x, pow(r.y, n1) / uShellP.y) * sign(q) * pow(max(s, 1e-3), -n1);
}
// 曲面の部屋の開口（光と景色が通る所）か：天井の穴・奥の壁の窓・横の梁の下（柱の所を除く）。部材の面（1104〜）は開口ではない
bool shellOpen(int face, vec3 p) {
  if (face >= 1104) return false;
  if (face >= 1096) return shellHoleF(p.xz) >= 0.0;
  if (abs(p.x) <= uShellP.w) return shellWinF(p.xy) >= 0.0;
  if (p.y >= uShellQ.x) return false;
  return shellColumnAt(p, 1.0) < 0; // 壁の内側の面（s = 1）の所として確かめる（s を求める pow を省く）
}
// 部屋の内側を向く向き。部材の面（1104〜）は、天井の穴・窓の内側の面なら開口の中へ、梁の下の面なら下へ、柱なら柱の外へ
vec3 shellNormal(int face, vec3 p) {
  // 部屋の外から見た部材の外側の面（1120〜）：天井の上の面は上へ、手前の面は手前へ、ほかは平面の形の外へ
  if (face >= 1120) {
    int dr = face & 7;
    if (dr == 2) { vec2 g; shellCeil(p.xz, g); return normalize(vec3(-g.x, 1.0, -g.y)); }
    if (dr == 4) return vec3(0.0, 0.0, 1.0);
    vec2 r = max(abs(p.xz) / uShellP.xy, vec2(1e-6));
    float n1 = uShellP.z - 1.0;
    return normalize(vec3(pow(r.x, n1) / uShellP.x * sign(p.x), 0.0, pow(r.y, n1) / uShellP.y * sign(p.z)));
  }
  if (face >= 1104) {
    int dr = face & 7;
    const float E = 0.005;
    if (dr == 2) {
      vec2 g = vec2(shellHoleF(p.xz + vec2(E, 0.0)) - shellHoleF(p.xz - vec2(E, 0.0)), shellHoleF(p.xz + vec2(0.0, E)) - shellHoleF(p.xz - vec2(0.0, E)));
      return normalize(vec3(g.x, 1e-6, g.y));
    }
    if (dr == 5) {
      vec2 g = vec2(shellWinF(p.xy + vec2(E, 0.0)) - shellWinF(p.xy - vec2(E, 0.0)), shellWinF(p.xy + vec2(0.0, E)) - shellWinF(p.xy - vec2(0.0, E)));
      return normalize(vec3(g, 1e-6));
    }
    if (abs(p.y - uShellQ.x) < 2e-3) return vec3(0.0, -1.0, 0.0);
    // 柱：いちばん近い面（内側の面・両横の面）。距離は m に直してくらべる
    float side = p.x > 0.0 ? 1.0 : -1.0, X = abs(p.x) / uShellP.x, Z = -p.z / uShellP.y, th = atan(Z, X), s = shellS(p.xz);
    float best = 1e9;
    vec3 n = vec3(0.0, 1.0, 0.0);
    for (int k = 0; k < int(uShellHW.w); k++) {
      vec4 c = uShellCol[k];
      if (c.x != side) continue;
      float rr = length(p.xz);
      vec3 gth = normalize(vec3(-side * Z / uShellP.x, 0.0, -X / uShellP.y));
      if (abs(th - c.y) * rr < best) { best = abs(th - c.y) * rr; n = -gth; }
      if (abs(th - c.z) * rr < best) { best = abs(th - c.z) * rr; n = gth; }
      if (th >= c.y && th <= c.z) {
        vec4 w = uShellColS[k];
        float dIn = abs(s - shellBow(k, p.y)) * uShellP.x;
        if (dIn < best) {
          best = dIn;
          vec2 gs = shellSGrad(p.xz, s);
          n = -normalize(vec3(gs.x, -(w.y + 2.0 * w.z * p.y), gs.y));
        }
      }
    }
    return n;
  }
  if (face >= 1096) {
    vec2 g;
    shellCeil(p.xz, g);
    return normalize(vec3(g.x, -1.0, g.y));
  }
  vec2 r = max(abs(p.xz) / uShellP.xy, vec2(1e-6));
  float n1 = uShellP.z - 1.0;
  vec2 gr = vec2(pow(r.x, n1) / uShellP.x, pow(r.y, n1) / uShellP.y) * sign(p.xz);
  return -normalize(vec3(gr.x, 0.0, gr.y));
}
// 横の開口の外の柱・梁：柱の両横の面（部屋の中心を通る縦の平面 θ = 一定）・柱の内側の面（弓なり）・梁の下の面（y = 梁の下の高さ）に当たれば距離。なければ −1。
// ds：p での s の増え方（光線の長さあたり）、sp：p の s
float shellMember(vec3 p, vec3 d, float ds, float sp) {
  float side = p.x > 0.0 ? 1.0 : -1.0, best = -1.0;
  if (d.y > 1e-5) {
    float tb = (uShellQ.x - p.y) / d.y;
    if (shellS((p + d * tb).xz) <= uShellBeam.y) best = tb;
  }
  for (int k = 0; k < int(uShellHW.w); k++) {
    vec4 c = uShellCol[k], w = uShellColS[k];
    if (c.x != side) continue;
    // 両横の面
    for (int j = 0; j < 2; j++) {
      float th = j == 0 ? c.y : c.z;
      vec3 n = vec3(side * sin(th) / uShellP.x, 0.0, cos(th) / uShellP.y);
      float dn = dot(n, d);
      if (abs(dn) < 1e-7) continue;
      float tp = -dot(n, p) / dn;
      if (tp <= 1e-5 || (best >= 0.0 && tp >= best)) continue;
      vec3 q = p + d * tp;
      if (q.x * side <= 0.0 || q.z > 0.0 || q.y < 0.0 || q.y > uShellQ.x) continue;
      float sq = shellS(q.xz), si = shellBow(k, q.y);
      if (sq < si - 1e-3 || sq > si + w.w) continue;
      best = tp;
    }
    // 内側の面：s ≈ sp + ds·t と、弓なりの式 bow(y)（y = p.y + d.y·t）が等しくなる所（t の 2 次方程式）。ニュートン法 1 回で直す
    float A = -w.z * d.y * d.y, B = ds - d.y * (w.y + 2.0 * w.z * p.y), C = sp - (w.x + p.y * (w.y + p.y * w.z));
    if (C >= 0.0) continue; // p で柱の内側の面より外（柱の足もと・上の端）：内側の面の所の確かめ（shellOpen）で扱う
    float ti;
    if (abs(A) < 1e-8) ti = -C / B;
    else {
      float disc = B * B - 4.0 * A * C;
      if (disc < 0.0) continue;
      float sq = sqrt(disc), r1 = (-B - sq) / (2.0 * A), r2 = (-B + sq) / (2.0 * A);
      ti = min(r1, r2) > 0.0 ? min(r1, r2) : max(r1, r2);
    }
    if (ti <= 1e-5 || (best >= 0.0 && ti >= best)) continue;
    vec3 q = p + d * ti;
    ti -= (shellS(q.xz) - shellBow(k, q.y)) / max(ds - d.y * (w.y + 2.0 * w.z * q.y), 1e-4);
    q = p + d * ti;
    float th = atan(-q.z / uShellP.y, abs(q.x) / uShellP.x);
    if (ti <= 1e-5 || th < c.y || th > c.z || q.y < 0.0 || q.y > uShellQ.x) continue;
    best = ti;
  }
  return best;
}
// 部材の立体：内側の面の開口の所 p を抜けた光線が、部材（天井の板・奥の壁・柱・梁）の側面に当たれば、そこまで進めて面の番号に 16 を足す。
// 天井の穴・窓の内側の面は、開口の中かを表す値 f（縁までのおおよその距離）を、部材の厚みの中の何か所か（uShellIt.z）で確かめ、外に出た区間を直線とみて縁を出す
// （穴と穴の間の細い帯（約 15cm）を斜めに見る光線が、帯を飛び越さないように細かく確かめる）。
// 部材の中から出る光線（側面で照り返した光線）は、開口の中へ出るとして扱う（部屋の中へ戻る光は数えない）
float shellSolid(vec3 o, vec3 d, float t, inout int face) {
  vec3 p = o + d * t;
  int which = face >= 1096 ? 0 : (abs(p.x) <= uShellP.w ? 1 : 2);
  float L, ds = 0.0, sp = 1.0;
  if (which == 0) {
    vec2 g;
    shellCeil(p.xz, g);
    // 残りの厚み：内側の面からなら板の厚さ。部材の中から出る光線（側面から日差しを確かめるとき）は、上の面までの残り
    L = max(shellCeil(p.xz, g) + uShellT.x - p.y, 0.0) / max(d.y - dot(g, d.xz), 1e-3);
  } else {
    // 外へ進むと s が増える。s が sk になる所までの距離は、おおよそ (sk − 1) / (ds/dt)
    vec2 r = max(abs(p.xz) / uShellP.xy, vec2(1e-6));
    float n1 = uShellP.z - 1.0;
    ds = dot(vec2(pow(r.x, n1) / uShellP.x, pow(r.y, n1) / uShellP.y) * sign(p.xz), d.xz);
    if (ds <= 1e-4) return t;
    sp = max(shellS(p.xz), 1.0);
    L = max(uShellT.w - sp, 0.0) / ds;
  }
  float e = -1.0;
  if (which < 2) {
    // 開口の中かの値 f（縁までのおおよその距離）を、部材の厚みの中の何か所かで確かめる。
    // 光線が厚みの中で横に進む長さ（travel）より縁から十分遠ければ、縁は越えないので確かめない。確かめる所の数は、横に進む長さ 6cm ごとに 1 つ（最大 uShellIt.z）。
    // 穴と穴の間の細い帯（約 15cm）を飛び越さず、ほとんどの光線（開口から空を見る光線）では 1〜2 か所で済む（いつも 8 か所だと、部屋全体が約 1.4 倍重かった）
    float a = 0.0, f0 = which == 0 ? shellHoleF(p.xz) : shellWinF(p.xy);
    if (f0 < 0.0) return t;
    float travel = L * length(which == 0 ? d.xz : d.xy);
    if (f0 <= 2.0 * travel + 0.01) {
      int N = clamp(int(ceil(travel / 0.06)), 1, int(uShellIt.z));
      for (int k = 1; k <= N; k++) {
        float tk = L * float(k) / float(N);
        vec3 q = p + d * tk;
        if ((which == 0 ? shellHoleF(q.xz) : shellWinF(q.xy)) < 0.0) {
          // カメラの光線（gPrecise）だけ、縁を 2 分法（uShellIt.w 回）で詰め、部材の側（開口の外）の点にする。粗いままだと、そこから日差しを確かめる点が開口の内と外にばらつき、格子の模様が出た。
          // 日差しが届くかの確かめは、当たるかどうかだけ分かればよいので詰めない
          float b = tk;
          for (int j = 0; j < (gPrecise ? int(uShellIt.w) : 0); j++) {
            float m = 0.5 * (a + b);
            vec3 qm = p + d * m;
            if ((which == 0 ? shellHoleF(qm.xz) : shellWinF(qm.xy)) < 0.0) b = m; else a = m;
          }
          e = max(b, 1e-4);
          break;
        }
        a = tk;
      }
    }
  } else if (shellOpen(face, p)) e = shellMember(p, d, ds, sp);
  if (e > 0.0) { t += e; face += 16; }
  return t;
}
// ---- 部屋の外から見る（建物の外側）----
// 部屋の中（平面の形の内側・手前より奥・部屋の箱の下（水盤の底）と天井の下の面の間）か
bool shellInterior(vec3 p) {
  vec2 g;
  return shellSe(p.xz) < 0.0 && p.z < 0.0 && p.y > uRoomMin.y && p.y < shellCeil(p.xz, g);
}
// 部材の中か：正なら部材の中（値は面までのおおよその距離、m）。k：0 天井の板・1 奥の壁・3 梁・2 + 4i 柱 i
float shellSolidF(vec3 p, out int k) {
  vec2 g;
  float c = shellCeil(p.xz, g), s = shellS(p.xz), A = uShellP.x, u = abs(p.x), top = c + uShellT.x - p.y, fz = -p.z;
  // 天井の板
  float best = min(min(min((1.0 - s) * A, p.y - c), min(top, -shellHoleF(p.xz))), fz);
  k = 0;
  // 奥の壁（床から天井の上の面まで）
  float f = min(min(min((s - 1.0) * A, (uShellT.w - s) * A), min(p.y, top)), min(uShellP.w + 0.08 - u, -shellWinF(p.xy)));
  if (f > best) { best = f; k = 1; }
  // 梁（横）
  f = min(min(min((s - 1.0) * A, (uShellBeam.y - s) * A), min(p.y - uShellQ.x, top)), min(u - uShellP.w, fz));
  if (f > best) { best = f; k = 3; }
  // 柱（床から天井の上の面まで。弓なり）
  float side = p.x > 0.0 ? 1.0 : -1.0, th = atan(-p.z / uShellP.y, u / uShellP.x), rr = length(p.xz);
  for (int i = 0; i < int(uShellHW.w); i++) {
    vec4 cc = uShellCol[i];
    if (cc.x != side) continue;
    float si = shellBow(i, p.y);
    f = min(min(min((th - cc.y) * rr, (cc.z - th) * rr), min((s - si) * A, (si + uShellColS[i].w - s) * A)), min(min(p.y, top), fz));
    if (f > best) { best = f; k = 2 + 4 * i; }
  }
  return best;
}
// 部屋の外から当たった部材の面の番号：いちばん近い面で決める。外側の面は 1120 + 向き（天井の上 2・手前 4）
int shellOuterFace(vec3 q, int k) {
  vec2 g;
  float c = shellCeil(q.xz, g), s = shellS(q.xz), A = uShellP.x, u = abs(q.x), top = c + uShellT.x - q.y, fz = -q.z;
  int wall = 1088 + (u <= uShellP.w ? 5 : (q.x > 0.0 ? 0 : 1));
  if (k == 0) {
    float h = -shellHoleF(q.xz), bot = q.y - c, m = min(min(min((1.0 - s) * A, bot), min(top, h)), fz);
    return m == top ? 1122 : m == fz ? 1124 : m == h ? 1114 : m == bot ? 1098 : wall + 32;
  }
  if (k == 1) {
    float w = -shellWinF(q.xy), m = min(min((uShellT.w - s) * A, w), min(top, (s - 1.0) * A));
    return m == top ? 1122 : m == w ? 1109 : m == (s - 1.0) * A ? 1093 : 1125;
  }
  if (k == 3) {
    float bot = q.y - uShellQ.x, m = min(min((uShellBeam.y - s) * A, bot), min(top, fz));
    return m == top ? 1122 : m == fz ? 1124 : m == bot ? wall + 16 : wall + 32;
  }
  int i = (k - 2) >> 2;
  float out_ = shellBow(i, q.y) + uShellColS[i].w - s;
  return out_ * A < 0.01 ? wall + 32 : (top < 0.01 ? 1122 : wall + 16);
}
// 光線が距離 t より手前で壁・天井に当たれば、その面の番号と距離にする
float shellExit(vec3 o, vec3 d, float t, inout int face) {
  // 壁：平面の形の式は光線に沿って凸なので、外に出ていれば当たる所は 1 つ。外の側からニュートン法で近づく（行き過ぎない。6 回で 0.1mm 以内）
  if (shellSe(o.xz) >= 0.0) { face = 1088 + (abs(o.x) <= uShellP.w ? 5 : (o.x > 0.0 ? 0 : 1)); return 1e-5; }
  float tw = t;
  // 奥の壁のいちばん奥（x = 0）は外枠の奥の面にちょうど接するので、外枠で止まった点が丸めの誤差で壁の内側に出ることがある（縦の点線が出た）。
  // 壁の面の上（わずかに内側）も、壁に当たったとして求める（内側から始めても、ニュートン法は先の当たる所へ進む）
  if (shellSe(o.xz + d.xz * t) > -1e-4) {
    float n = uShellP.z, n1 = n - 1.0;
    // 超楕円を囲む楕円（倍率 2^(1/2 − 1/n)）から光線が出る所から始める。外枠の箱の角から始めるより近く、4 回で面から 0.3mm 以内（6 回だった）
    vec2 ea = uShellP.xy * exp2(0.5 - 1.0 / n), eo = o.xz / ea, ed = d.xz / ea;
    float qa = dot(ed, ed), qb = dot(eo, ed), qd = qb * qb - qa * (dot(eo, eo) - 1.0);
    if (qd > 0.0 && qa > 1e-12) tw = min(tw, (-qb + sqrt(qd)) / qa);
    for (int k = 0; k < 4; k++) {
      vec2 q = o.xz + d.xz * tw;
      vec2 r = max(abs(q) / uShellP.xy, vec2(1e-6));
      vec2 rn1 = vec2(pow(r.x, n1), pow(r.y, n1));
      float f = dot(rn1, r) - 1.0;
      float df = n * dot(rn1 / uShellP.xy * sign(q), d.xz);
      if (df <= 1e-9) break;
      tw -= f / df;
    }
    vec3 p = o + d * tw;
    t = tw;
    face = 1088 + (abs(p.x) <= uShellP.w ? 5 : (p.x > 0.0 ? 0 : 1));
  }
  // 天井：その点までに天井より上に出ていれば、間で当たる。3 つに分けて最初に上に出る区間を探し、ニュートン法 3 回（はみ出せば半分に）で 5mm 以内
  vec2 g;
  vec3 pe = o + d * t;
  float he = pe.y - shellCeil(pe.xz, g);
  if (he > 0.0) {
    float a = 0.0, fa = o.y - shellCeil(o.xz, g), b = t, fb = he;
    if (fa >= 0.0) { face = 1098; return 1e-5; }
    for (int k = 1; k < 3; k++) {
      float tk = t * float(k) / 3.0;
      vec3 pk = o + d * tk;
      float fk = pk.y - shellCeil(pk.xz, g);
      if (fk > 0.0) { b = tk; fb = fk; break; }
      a = tk; fa = fk;
    }
    float tc = a - fa * (b - a) / (fb - fa);
    for (int k = 0; k < 3; k++) {
      vec3 pm = o + d * tc;
      float fm = pm.y - shellCeil(pm.xz, g);
      float df = d.y - dot(g, d.xz);
      if (fm > 0.0) b = tc; else a = tc;
      float tn = tc - fm / df;
      tc = abs(df) > 1e-9 && tn >= a && tn <= b ? tn : 0.5 * (a + b);
    }
    t = tc;
    face = 1098;
  }
  return t;
}
// #end

// 部屋の内側から出る点（光線が最初に当たる面）。面：0 = +x, 1 = -x, 2 = +y（天井）, 3 = -y（床）, 4 = +z（手前）, 5 = -z（奥・スクリーン）。
// 読み込んだ部屋の形のときは、その面（部屋の中の物は 8 + 向き）。形の面がない所（開いた手前など）は、外枠の直方体の面
float exitRoom(vec3 o, vec3 d, out int face) {
  vec3 dd = safeDir(d);
  vec3 bound = mix(uRoomMin, uRoomMax, step(0.0, dd));
  vec3 t = (bound - o) / dd;
  float tb;
  if (t.x <= t.y && t.x <= t.z) { face = dd.x > 0.0 ? 0 : 1; tb = t.x; }
  else if (t.y <= t.z) { face = dd.y > 0.0 ? 2 : 3; tb = t.y; }
  else { face = dd.z > 0.0 ? 4 : 5; tb = t.z; }
  // #shapes
  if (uFilletCount + uFrameOn > 0.5) tb = analyticExit(o, d, tb, face);
  // #end
  // #shell
  tb = shellExit(o, d, tb, face);
  // #end
  return uPrimCount > 0.5 ? meshExit(o, d, tb, face) : tb;
}
// exitRoom に、曲面の部屋の部材の立体（天井の板・奥の壁の厚み、柱・梁の側面）を足したもの。
// 立体を確かめる式は長く、exitRoom は呼ぶ所ごとにシェーダーの中に展開されるので、全部で使うと WebGL2 でシェーダーが大きくなりすぎて GPU が止まる。
// そこで、見え方に効く所だけで使う：カメラから見える面（primaryHit）と、日差しが届くか（seesOutside）。照り返しの光線などは、部材を内側の面の厚みのない形で扱う
float exitRoomSolid(vec3 o, vec3 d, out int face) {
  float t = exitRoom(o, d, face);
  // #shell
  if (face >= 1088 && face < 1104) t = shellSolid(o, d, t, face);
  // #end
  return t;
}
// 面の向き（部屋の中の物 8〜13、向きを面ごとに持つ面 16 + 8i + 向き、式で描く丸み 1024〜 は、いちばん近い向きの番号 0〜5 に）。
// どの面の番号も、8 で割った余りが向きの番号
int dirOf(int face) { return face & 7; }

// 面の平面（面の外側まで広げたもの）との交点までの距離
float planeT(int face, vec3 o, vec3 d) {
  vec3 dd = safeDir(d);
  if (face == 0) return (uRoomMax.x - o.x) / dd.x;
  if (face == 1) return (uRoomMin.x - o.x) / dd.x;
  if (face == 2) return (uRoomMax.y - o.y) / dd.y;
  if (face == 3) return (uRoomMin.y - o.y) / dd.y;
  if (face == 4) return (uRoomMax.z - o.z) / dd.z;
  return (uRoomMin.z - o.z) / dd.z;
}

// 面の上の位置を 0〜1 の座標に（光の揺らぎの画像を読み書きするため）
vec2 faceUV(int face, vec3 p) {
  face = dirOf(face);
  vec3 q = (p - uRoomMin) / (uRoomMax - uRoomMin);
  if (face == 0 || face == 1) return vec2(q.z, q.y);
  if (face == 2 || face == 3) return vec2(q.x, q.z);
  return vec2(q.x, q.y);
}

vec3 axisNormal(int face) {
  if (face == 0) return vec3(-1.0, 0.0, 0.0);
  if (face == 1) return vec3(1.0, 0.0, 0.0);
  if (face == 2) return vec3(0.0, -1.0, 0.0);
  if (face == 3) return vec3(0.0, 1.0, 0.0);
  if (face == 4) return vec3(0.0, 0.0, -1.0);
  return vec3(0.0, 0.0, 1.0);
}
// 面の点 p での、部屋の内側を向く向き。向きを面ごとに持つ面（16 + i）は、斜めの面なら 2 辺の外積、丸みの面なら丸みの中心から出す（なめらかに変わる）
vec3 inwardNormal(int face, vec3 p) {
  // #shell
  if (face >= 1088) return shellNormal(face, p);
  // #end
  // #noshapes
  return axisNormal(dirOf(face));
  // #end
  // #shapes
  if (face < 16) return axisNormal(dirOf(face));
  if (face >= 1024) {
    if (face >= 1064) {
      // 開口の内側：角の丸みなら中心へ、まっすぐな縁なら開口の中へ向く
      vec2 q = vec2(dot(p, uFrameU), dot(p, uFrameV));
      vec2 c; float r;
      vec2 n2;
      if (rrCorner(q, c, r)) n2 = normalize(c - q);
      else {
        vec4 R = uFrameRect;
        vec4 dist = vec4(q.x - R.x, R.y - q.x, q.y - R.z, R.w - q.y);
        float mn = min(min(dist.x, dist.y), min(dist.z, dist.w));
        n2 = mn == dist.x ? vec2(1.0, 0.0) : mn == dist.y ? vec2(-1.0, 0.0) : mn == dist.z ? vec2(0.0, 1.0) : vec2(0.0, -1.0);
      }
      vec3 n = n2.x * uFrameU + n2.y * uFrameV;
      return n;
    }
    if (face >= 1056) return axisNormal(dirOf(face));
    // 角の丸み：円柱の軸へ向く
    int j = (face - 1024) >> 3;
    vec3 n = uFilletC[j] - p;
    n -= uFilletA[j] * dot(n, uFilletA[j]);
    return normalize(n);
  }
  int i = (face - 16) >> 3;
  int code = int(uPrimInfo[i].y + 0.5) >> 1;
  vec3 an = axisNormal(code & 7);
  vec3 n = normalize(cross(uPrimU[i], uPrimV[i]));
  if (dot(n, an) < 0.0) n = -n;
  int kind = (code >> 3) & 7;
  if (kind < 2) return n;
  vec3 r = p - uPrimN[i];
  if (kind == 2) r.x = 0.0;
  else if (kind == 3) r.y = 0.0;
  else if (kind == 4) r.z = 0.0;
  vec3 c = normalize(r) * ((code >> 6) == 1 ? -1.0 : 1.0);
  return dot(c, n) > 0.2 ? c : n;
  // #end
}

bool inWindow1(int face, vec3 p) {
  if (face != uWinFace) return false;
  vec2 uv = face == 2 ? p.xz : p.zy;
  return uv.x > uWinRect.x && uv.x < uWinRect.y && uv.y > uWinRect.z && uv.y < uWinRect.w;
}

// 2 つ目の窓（天窓＋左の窓のときの天窓）
bool inWindow2(int face, vec3 p) {
  return uWin2On > 0.5 && face == 2 && p.x > uWin2Rect.x && p.x < uWin2Rect.y && p.z > uWin2Rect.z && p.z < uWin2Rect.w;
}

// ガラスの壁（面ぜんたいが枠なしの一枚ガラス）。光と景色はそのまま通すので、計算の上では面ぜんたいが窓。画面に出す段階で、ガラスの映り込みを足す
// ガラスの面。窓（穴）の所は窓のまま（天窓のときに天井をガラスにすると、天窓のまわりの天井だけがガラスになる）
// 壁いっぱいの窓（1 つ目・2 つ目の窓のほかに開ける面）
// R の部分（式で描く角の丸み 1024 + 8j + 向き）を窓にするときも、穴として扱う
bool isOpen(int face) { return face < 8 ? (int(uOpenMask + 0.5) & (1 << face)) != 0 : face >= 1024 && face < 1056 && (int(uFilletOpen + 0.5) & (1 << ((face - 1024) >> 3))) != 0; }
// 窓の帯の中か：横・奥の壁と角の丸みのうち、手前の端より奥で、下と上の高さの間（床から天井までのガラス。窓枠の内側）
// 手前の端の上下の角は丸める（上は半径 uBandR.x、下は uBandR.y。横の壁の面の中で、奥行きと高さの向きに）
bool inBand(int face, vec3 p) {
  bool wall = face == 0 || face == 1 || face == 5 || (face >= 1024 && face < 1056);
  if (!wall || p.z >= uBand.y || p.y <= uBand.z || p.y >= uBand.w) return false;
  float r = p.y > 0.5 * (uBand.z + uBand.w) ? uBandR.x : uBandR.y;
  vec2 c = vec2(uBand.y - r, clamp(p.y, uBand.z + r, uBand.w - r));
  return p.z <= c.x || distance(vec2(p.z, p.y), c) <= r;
}
// 窓の帯のうち、窓枠の穴の中（ガラスの入る所）
bool inBandHole(int face, vec3 p) { return inBand(face, p) && p.z < uBandF.x && p.y > uBandF.y && p.y < uBandF.z; }
bool isGlass(int face, vec3 p) {
  // #shell
  if (face >= 1088) return (int(uGlassMask + 0.5) & (1 << dirOf(face))) != 0 && shellOpen(face, p);
  // #end
  // #band
  // 窓の帯のある部屋：帯だけがガラス（パネルの窓・ガラスの壁は使わない）。
  // 先頭で「帯なら true」と抜ける形にすると、Mac のシェーダーの組み立てが 100 秒を超えて GPU が止まるので、最後の式だけを差し替える
  // 開口のうち、窓枠の穴の中がガラス（外は窓枠。albedoLod で窓枠の色にする）。帯はひと続きなので、パネルの「ガラスの壁」の「奥」で帯全体を切り替える
  return (int(uGlassMask + 0.5) & 32) != 0 && inBandHole(face, p);
  // #end
  // #noband
  return face < 8 && (int(uGlassMask + 0.5) & (1 << face)) != 0 && !isOpen(face) && !inWindow1(face, p) && !inWindow2(face, p);
  // #end
}

bool inWindow(int face, vec3 p) {
  // #shell
  if (face >= 1088) return shellOpen(face, p);
  // #end
  // #band
  // 窓の帯の窓枠の穴は、ガラスがあってもなくても外へ抜ける（ガラスを外すと、ガラスのない開口になる）
  return inWindow1(face, p) || inWindow2(face, p) || isOpen(face) || inBandHole(face, p);
  // #end
  // #noband
  return inWindow1(face, p) || inWindow2(face, p) || isOpen(face) || isGlass(face, p);
  // #end
}
// 光線が抜けた所が、窓の点を選ぶ方法で選ばれうる窓か（1 = 窓、2 = 2 つ目の窓、0 = ガラスの壁だけ：その向きは窓の点を選ぶ方法では選ばれない）
int windowIndex(int face, vec3 p) { return inWindow2(face, p) ? 2 : (inWindow1(face, p) ? 1 : 0); }

// ---- ガラスの表面の形とプリズム ----
// 表面の高さ h（ガラスの面の上の 2 次元の位置 q、m）を、向きと長さの違う正弦波の重ね合わせで表す（波打ち 6 本・うねり 3 本の長い波・リブ 1 本の縦の筋）。
// 傾き g = ∇h と、曲がり具合 H = (hxx, hyy, hxy) を返す
const vec3 GLASS_W[6] = vec3[6](vec3(0.3, 1.0, 0.0), vec3(1.4, 0.73, 1.7), vec3(2.5, 1.31, 3.1), vec3(3.6, 0.58, 4.4), vec3(4.7, 1.12, 0.9), vec3(5.6, 0.87, 2.6));
// #band
// 窓の帯のガラスの表面の模様は、帯に沿って測った長さで貼る（横の壁・奥の角の丸み・奥の壁で模様がつながる。面ごとの向きで貼ると境目で景色の映りが切れる）。
// 奥の真ん中が 0 で、右へ +・左へ −。tu はその長さが増える向き。奥の角の丸みは 0 番目の丸み（左奥。右は左右対称）
float bandArc(vec3 p, out vec3 tu) {
  vec3 c = uFilletC[0];
  float R = uFilletR[0].x, cx = abs(c.x), ax = abs(p.x), u;
  if (p.z >= c.z) { u = cx + R * 1.5707963 + (p.z - c.z); tu = vec3(0.0, 0.0, 1.0); }
  else if (ax <= cx) { u = ax; tu = vec3(1.0, 0.0, 0.0); }
  else { float th = atan(ax - cx, c.z - p.z); u = cx + R * th; tu = vec3(cos(th), 0.0, sin(th)); }
  if (p.x < 0.0) { u = -u; tu.z = -tu.z; }
  return u;
}
vec2 glassUV(int f, vec3 p) { vec3 tu; return vec2(bandArc(p, tu), p.y); }
void glassAxes(int f, vec3 p, out vec3 tu, out vec3 tv) { bandArc(p, tu); tv = vec3(0.0, 1.0, 0.0); }
// #end
// #noband
vec2 glassUV(int f, vec3 p) { return f == 0 || f == 1 ? p.zy : (f == 2 ? p.xz : p.xy); }
void glassAxes(int f, vec3 p, out vec3 tu, out vec3 tv) {
  if (f == 0 || f == 1) { tu = vec3(0.0, 0.0, 1.0); tv = vec3(0.0, 1.0, 0.0); }
  else if (f == 2) { tu = vec3(1.0, 0.0, 0.0); tv = vec3(0.0, 0.0, 1.0); }
  else { tu = vec3(1.0, 0.0, 0.0); tv = vec3(0.0, 1.0, 0.0); }
}
// #end
void glassWaves(int f, vec2 q, out vec2 g, out vec3 H) {
  g = vec2(0.0);
  H = vec3(0.0);
  vec3 gw = uGlassWaveA[f];
  float kind = gw.x;
  if (kind < 0.5) return;
  float m = kind > 1.5 && kind < 2.5 ? 3.0 : 1.0; // うねり：3 倍長く、3 倍深い（傾きは同じくらい）
  for (int i = 0; i < 6; i++) {
    vec3 w = GLASS_W[i];
    if (kind > 2.5) { if (i > 0) break; w = vec3(0.0, 1.0, 0.0); } // リブ：横の向きだけに並ぶ縦の筋
    if (kind > 1.5 && kind < 2.5 && i > 2) break;
    float k = 6.2832 / (gw.y * w.y * m);
    vec2 kv = k * vec2(cos(w.x), sin(w.x));
    float a = gw.z * m * (kind > 2.5 ? 1.0 : 0.45);
    float ph = dot(kv, q) + w.z;
    g += a * cos(ph) * kv;
    H -= a * sin(ph) * vec3(kv.x * kv.x, kv.y * kv.y, kv.x * kv.y);
  }
}
// 虹の色（0 = 赤 → 1 = 紫、白を混ぜない）
vec3 glassHue(float s) { return clamp(abs(fract(s * 0.8 + vec3(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0); }
// 点 p に向き l から届く日差しが、ガラスを通ってきたときの倍率（色ごと）。ガラスでなければ 1。
// ガラスの色（uGlassTintF）と、表面の形による光の網目：ガラスの表面の傾きで光は (n−1)·∇h だけ曲がる（薄いプリズム、n = 1.5）。
// 距離 t 進むと、ガラスの上の位置 s を通った光が s + t·(n−1)·∇h(s) に届くので、点に届く光の明るさは 1 / |det(I + t·(n−1)·H)|（光が集まる所が明るい網目）。
// 虹：色ごとに屈折率を少しずつ変えて（本物のガラスの差 0.012 × 虹の強さ）7 色で重ねると、網目の縁が虹色になる。caustic = false なら色だけ
vec3 glassSunFactor(vec3 p, vec3 l, bool caustic) {
  if (uGlassMask < 0.5) return vec3(1.0);
  int f;
  float t = exitRoom(p, l, f);
  vec3 q = p + l * t;
  if (!isGlass(f, q)) return vec3(1.0);
  f = dirOf(f); // 曲面の部屋のガラスは、向きの番号の設定を使う
  if (!caustic || uGlassWaveA[f].x < 0.5) return uGlassTintF[f];
  vec2 uv = glassUV(f, q);
  float prism = uGlassWaveB[f].x;
  int ns = prism > 0.0 ? 7 : 1;
  vec3 sum = vec3(0.0), wsum = vec3(0.0);
  for (int j = 0; j < 7; j++) {
    if (j >= ns) break;
    float s = ns == 1 ? 0.5 : (float(j) + 0.5) / 7.0;
    float dn = 0.5 + 0.012 * prism * (s - 0.5);
    vec2 g; vec3 H;
    glassWaves(f, uv, g, H);
    glassWaves(f, uv - t * dn * g, g, H); // その点に届く光が通ったガラスの位置（1 回だけ近づける）
    // 光が集まり切る所（焦点）より遠くでは、網目は細かく折り重なるが、太陽の大きさ（0.53°）でぼけて見えなくなるので、焦点の手前で止める
    float a = min(t, uGlassWaveB[f].y / 0.5) * dn;
    float det = (1.0 + a * H.x) * (1.0 + a * H.y) - a * a * H.z * H.z;
    float I = min(1.0 / max(abs(det), 0.06), 8.0);
    // 太陽の大きさのぼけ：進んだ距離 × 0.0093（太陽の見かけの直径）が模様の大きさに近づくほど、網目は薄れる
    float blur = 3.1416 * t * 0.0093 / max(uGlassWaveA[f].y, 1e-3);
    I = mix(1.0, I, exp(-blur * blur));
    vec3 c = ns == 1 ? vec3(1.0) : glassHue(s);
    sum += c * I;
    wsum += c;
  }
  return uGlassTintF[f] * sum / wsum;
}

vec3 windowPoint(float r1, float r2) {
  float u = mix(uWinRect.x, uWinRect.y, r1), v = mix(uWinRect.z, uWinRect.w, r2);
  if (uWinFace == 0) return vec3(uRoomMax.x, v, u);
  if (uWinFace == 1) return vec3(uRoomMin.x, v, u);
  return vec3(u, uRoomMax.y, v);
}

vec3 windowOutward() {
  if (uWinFace == 0) return vec3(1.0, 0.0, 0.0);
  if (uWinFace == 1) return vec3(-1.0, 0.0, 0.0);
  return vec3(0.0, 1.0, 0.0);
}

bool onScreen(int face, vec3 p) {
  return uScreenArea != 0 && face == 5 && p.x > uScreenRect.x && p.x < uScreenRect.y && p.y > uScreenRect.z && p.y < uScreenRect.w;
}

// 面に貼った画像の色（光を返す割合）。貼っていない面は base。画像は部屋の中から見て正しい向き（上が上）になるように貼る。
// lod < 0 なら、見ている所からの距離と面の傾きで縮小の段（ミップマップ）を決める（照り返しの計算では大きな値を渡して平均の色を使う）
// 面がどの STEP の部品のものか（−1 = 部品なし・わからない）
int partOf(int face) {
  float t;
  if (face < 4) t = uPartA[face];
  else if (face < 8) t = face == 4 ? uPartB.x : uPartB.y;
  else if (face < 16) t = uPartB.z;
  else if (face >= 1088) t = 0.0;
  else if (face >= 1056) t = uPartB.w;
  else if (face >= 1024) t = uPartF[(face - 1024) >> 3];
  else { float z = uPrimInfo[(face - 16) >> 3].z; t = z < -0.5 ? -z : 0.0; }
  return int(t + 0.5) - 1;
}
vec3 texAlbedo(int face, vec3 p, vec3 base, float lod) {
  if (uTexOn < 0.5) return base;
  int g = face >= 1088 ? dirOf(face) : face >= 8 ? 6 : face; // 曲面の部屋の壁・天井は、向きの面の画像
  // STEP の部品ごとの画像があれば、そちらを使う
  int pt = partOf(face);
  if (pt >= 0 && uTexA[${TEX_SURFACES.length} + pt].x >= 0.0) g = ${TEX_SURFACES.length} + pt;
  vec3 a = uTexA[g];
  if (a.x < 0.0) return base;
  int d = dirOf(face);
  vec2 uv = d == 0 ? vec2(p.z, -p.y) : d == 1 ? vec2(-p.z, -p.y) : d == 2 ? vec2(-p.x, p.z) : d == 3 ? vec2(p.x, p.z) : d == 4 ? vec2(-p.x, -p.y) : vec2(p.x, -p.y);
  // 角の丸み（R）は、曲がりに沿って貼る（横は軸の向きの位置、縦は円弧の長さ）。向きの面に写すと、曲がりで画像が伸びるため
  if (face >= 1024 && face < 1056) {
    int j = (face - 1024) >> 3;
    vec3 r = p - uFilletC[j];
    uv = vec2(dot(p, uFilletA[j]), uFilletR[j].x * atan(dot(r, uFilletD[j]), dot(r, uFilletB[j])));
  }
  uv *= a.yz;
  if (lod < 0.0) {
    vec3 v = p - uCamPos;
    float dist = max(length(v), 1e-4);
    float c = max(abs(dot(v / dist, inwardNormal(face, p))), 0.15);
    lod = log2(max(dist * uPixAngle / c * max(a.y, a.z) * ${TEX_SIZE}.0, 1e-6));
  }
  return min(textureLod(uTexArr, vec3(uv, a.x), lod).rgb * uTexB[g].x, vec3(0.95));
}

vec3 albedoLod0(int face, vec3 p, float lod);
// 面が光を返す割合（反射率）に、パネルの「壁・床・天井の明るさ」を掛ける
vec3 albedoLod(int face, vec3 p, float lod) {
  int d = face < 8 ? face : face & 7;
  float k = d == 3 ? uSurfGain.y : d == 2 ? uSurfGain.z : uSurfGain.x;
  return min(albedoLod0(face, p, lod) * k, vec3(0.95));
}
vec3 albedoLod0(int face, vec3 p, float lod) {
  // #band
  if (inBand(face, p)) return vec3(0.560, 0.600, 0.660); // 窓枠（開口のうち、ガラスでない所）。明るい青みのグレー
  // #end
  if (face == 3) return texAlbedo(3, p, vec3(${FLOOR_ALBEDO.toFixed(3)}), lod);
  if (onScreen(face, p)) return vec3(${SCREEN_ALBEDO.toFixed(3)}) * vec3(0.92, 0.96, 1.05);
  return texAlbedo(face, p, vec3(${WALL_ALBEDO.toFixed(3)}), lod);
}
vec3 albedo(int face, vec3 p) { return albedoLod(face, p, -1.0); }

// 画面に出す段階（見える空）だけ true。「選んだ色のまま」のときは、見える空だけ uViewSky*（部屋を照らす空の光は uSky* のまま）
bool gView = false;
// カメラの光線が、部屋の外から部材の外側の面に当たったとき true（その所の日差しは、部材どうしの影を数えずに当てる）
bool gExterior = false;
vec3 skyRadiance(vec3 d) {
  float t = sqrt(max(d.y, 0.0));
  if (gView) return mix(uViewSkyBottom, uViewSkyTop, t);
  return mix(uSkyBottom, uSkyTop, t);
}

${GLSL_SIMPLEX3}
// 雲の濃さ（0〜1）。visuals の「光の雲」と同じ作り方（大きさを約半分ずつにしたノイズの重ね合わせ）を、空の水平な面の上に置く
float cloudSum(vec2 q, vec3 off, int octaves) {
  float s = 0.0, a = 0.55, f = 1.0;
  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    s += a * snoise(vec3((q + off.xy) * f + vec2(17.3, -9.1) * float(i), off.z * (1.0 + 0.35 * float(i))));
    f *= 2.03;
    a *= 0.5;
  }
  return s;
}
vec2 cloudCellHash(vec2 c) { return fract(sin(vec2(dot(c, vec2(127.1, 311.7)), dot(c, vec2(269.5, 183.3)))) * 43758.5453); }
// 雲の群れ方の模様：x = まだら（雲の大きさの約 4.5 倍のゆっくりした模様。雲の多い所と晴れ間の多い所）、
// y = かたまり（升目ごとに大きさのちがう丸い塊を 1 つ置く。ボロノイ。塊の中心は時間でゆっくり動く）
vec2 cloudGroups(vec2 q, vec3 off) {
  vec2 p = q + off.xy;
  // 使わない群れ方を飛ばすときは、0 にした方を求めない（掛ける値が 0 なので見た目は変わらない）
  bool skip = uCloudPerf.z > 0.5;
  float g = skip && uCloudGroup.x <= 0.0 ? 0.0 : snoise(vec3(p * 0.22 + vec2(31.7, 5.3), off.z * 0.25));
  vec2 c = p * 0.8, i = floor(c), f = c - i;
  float k = 0.0;
  if (skip && uCloudGroup.y <= 0.0) return vec2(g, k);
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 o = vec2(float(x), float(y)), h = cloudCellHash(i + o);
      vec2 pt = o + 0.2 + 0.6 * h + 0.12 * sin(off.z * 3.0 + 6.2832 * h.yx);
      // 塊ごとに大きさ・濃さを変える（小さく薄い塊もあると、本物の積雲の群れらしい）
      float r = 0.22 + 0.45 * fract(h.x * 7.31 + h.y * 3.17);
      float a = 0.55 + 0.45 * fract(h.x * 13.7 + h.y * 5.93);
      float dd = length(f - pt) / r;
      k = max(k, a * (1.0 - dd * dd));
    }
  }
  return vec2(g, k);
}
// 雲の模様（雲の量で切り抜く前の値。0.5 前後）。2D の雲・雲の影・光のふり・立体の雲の広がりで同じものを使う
float cloudField(vec2 q, int octaves) {
  float s = cloudSum(q, uCloudOffA, octaves);
  float w = uCloudBlend;
  if (w > 0.0) s = (s * (1.0 - w) + cloudSum(q, uCloudOffB, octaves) * w) / sqrt((1.0 - w) * (1.0 - w) + w * w);
  // かたまりを強くするほど、なめらかな模様を弱めて、塊の形を前に出す
  float d = 0.5 + 0.5 * s * uCloudContrast * (1.0 - 0.35 * uCloudGroup.y);
  if (uCloudGroup.x + uCloudGroup.y > 0.0) {
    vec2 e = cloudGroups(q, uCloudOffA);
    if (w > 0.0) e = mix(e, cloudGroups(q, uCloudOffB), w);
    // 雲の量を変えても、全体の雲の割合がほぼ変わらないように差し引く値（0.24）を決めた
    d += 0.45 * uCloudGroup.x * e.x + 0.55 * uCloudGroup.y * (e.y - 0.24);
  }
  return d;
}
float cloudDensity(vec2 xz, int octaves) {
  // 雲の量でしきい値を決め、それより濃い所を雲にする（量 0 で快晴、1 で全天の雲）。境目は少しぼかす
  float d = cloudField(xz * uCloudScale, octaves);
  float th = 0.8 - 0.6 * uCloudAmount;
  return smoothstep(th - 0.12, th + 0.12, d);
}
// 日差しが雲を通り抜ける割合。点 p から太陽の向きへ進んで雲の高さに届いた所の濃さで決める
// （雲の影の縁は数十〜数百 m の幅でぼけるので、細かい層は省いて 3 層で求める）
// ---- I：光のカーテン（雲のすき間から差す日差しの筋）----
// 点 p に届く日差しの割合。日差しの向きに部屋の上（天井 + 20m）までさかのぼった所で、雲のすき間の模様を読む（筋は太陽の向きに平行）。
// すき間は、太陽の方位に垂直な向きに細長く伸ばす（カーテンらしく見える）。部屋の中（と床の下の水盤）だけに掛け、窓の外の海などには掛けない
// 点 p から日差しの向きに空の面までさかのぼった位置（m）。雲はゆっくり横（太陽の方位に垂直な向き）へ流れるので、流れた分を引く
// 光の出どころを真上の別の光にしたときは、筋は真下へ降り、すき間を伸ばす向きはパネルの「カーテンの向き」。日差し（太陽・月）は I の影響を受けない
// E・F・G・H・I で使う揺らぎと網目（I の真上の光の形にも使うので、部屋の光の計算からも読めるここに置く）
// ゆっくり形を変える、なめらかな揺らぎ（-1〜1 くらい）。座標を自分の揺らぎで少しゆがめて、丸みのある不規則な形にする
float orgNoise(vec2 q, float t) {
  vec2 w = q + 0.6 * vec2(sin(q.y * 1.7 + t * 0.9), sin(q.x * 1.3 - t * 0.7));
  return 0.5 * sin(w.x * 2.1 + t) + 0.35 * sin(w.y * 2.7 - 1.3 * t + 1.1) + 0.15 * sin((w.x + w.y) * 4.3 + 0.7 * t);
}
vec2 shimHash(vec2 c) {
  return fract(sin(vec2(dot(c, vec2(127.1, 311.7)), dot(c, vec2(269.5, 183.3)))) * 43758.5453);
}
// x のいちばん近い網目の線までの距離（網目の 1 つ分 = 1）
float shimCell(vec2 x, float t) {
  vec2 i = floor(x), f = fract(x);
  float d1 = 8.0, d2 = 8.0;
  for (int b = -1; b <= 1; b++) {
    for (int a = -1; a <= 1; a++) {
      vec2 g = vec2(float(a), float(b));
      vec2 r = g + 0.5 + 0.4 * sin(t + 6.2832 * shimHash(i + g)) - f;
      float d = dot(r, r);
      if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
    }
  }
  return sqrt(d2) - sqrt(d1);
}
// 同じ点のIとHは、ゆがめた座標と網目を共有。フラグメントごとに初期化される。
bool gShimValid = false;
vec2 gShimQ;
vec3 gShimBase;
vec3 shimBase(vec2 q) {
  if (gShimValid && all(equal(q, gShimQ))) return gShimBase;
  float t = uShimShape.w;
  vec2 x = q / uShimShape.x;
  if (uShimShape.z != 0.0) {
    x += uShimShape.z * vec2(orgNoise(x * 0.5, t), orgNoise(x * 0.5 + 7.3, 1.1 * t));
  }
  gShimQ = q;
  gShimBase = vec3(x, shimCell(x, t));
  gShimValid = true;
  return gShimBase;
}
bool curtAbove() { return uCurtSrc.x > 0.5; }
// H の網目に沿った幕のぼかし（網目の 1 つ分 = 1）。空気の中の筋を調べる点の間隔に合わせて幕を広げ、細い幕を飛ばして縞（モアレ）が出ないようにする
float gCurtBlur = 0.0;
// H の網目に沿った幕の、厚みの半分と縁の幅（網目の 1 つ分 = 1）
vec2 curtSheetW() { return vec2(0.01 + 0.12 * (0.75 - uCurtShape.z) / 1.5, 0.03 + 0.4 * uCurtShape.w); }
// H の網目に沿った幕の、平均の明るさ（照り返しで使う。細かい網目を平均すると一様な光になる）。
// 網目の線の長さは 1 つ分の面積あたり約 2 なので、線のまわりの幅 w の帯は面積の約 2w。幕を出すのはまだらの約半分
float curtSheetAvg() {
  vec2 sw = curtSheetW();
  return mix(uCurtLook.z, 1.0, 0.5 * min(1.0, 2.0 * (sw.x + 0.5 * sw.y)));
}
// 真上の光のときの、カーテンの上端の高さ（m、部屋の座標）
float curtTop() { return uCurtTop.x; }
// 真上の光のとき、上端を支点に、下ほど大きく左右（x の向き）へ揺らす（つるした布のように。奥行きの位置で揺れ方を少しずらす）
float curtSway(vec3 p) {
  if (!curtAbove() || uCurtTop.y <= 0.0) return 0.0;
  float hang = clamp((curtTop() - p.y) / max(curtTop() - uRoomMin.y, 0.1), 0.0, 1.0);
  float ph = uCurtTop.z;
  return uCurtTop.y * hang * (0.65 * sin(ph + 0.45 * p.z) + 0.35 * sin(1.63 * ph + 0.9 * p.z + 1.7));
}
vec3 curtL() { return curtAbove() ? vec3(0.0, 1.0, 0.0) : uSunDir; }
vec2 curtAz() { return curtAbove() ? uCurtSrc.zw : normalize(uSunDir.xz + vec2(1e-5, 0.0)); }
vec2 curtainPlane(vec3 p) {
  vec3 L = curtL();
  vec2 az = curtAz();
  vec2 q = p.xz + L.xz * ((uRoomMax.y + 20.0 - p.y) / max(L.y, 0.02));
  q.x += curtSway(p);
  return q - vec2(-az.y, az.x) * (1.5 * uCurtLook.w * uCurtShape.x * uCurtShape.y);
}
float curtainMask(vec3 p) {
  if (uCurtOn < 0.5 || (!curtAbove() && uSunDir.y <= 0.02)) return 1.0;
  if (p.x < uRoomMin.x - 0.1 || p.x > uRoomMax.x + 0.1 || p.z < uRoomMin.z - 0.1 || p.z > uRoomMax.z + 0.1 || p.y > max(uRoomMax.y, curtAbove() ? curtTop() : 0.0) + 0.1 || p.y < uRoomMin.y - 3.0) return 1.0;
  vec2 q = curtainPlane(p);
  // 真上の光で「H の網目に沿う」形：H と同じ網目（同じ大きさ・ゆがみ・動き）の線のまわりだけを光の幕にする。
  // 幕の厚みは「日が差す所の割合」、縁は「縁のやわらかさ」で決める
  if (curtAbove() && uCurtTop.w > 0.5) {
    float ts = uShimShape.w;
    float e = shimBase(q).z;
    vec2 sw = curtSheetW();
    // 調べる点の間隔だけ幕を広げ、そのぶん淡くする（光の量は変えない）
    float b = gCurtBlur, wE = sw.x + 0.5 * sw.y;
    // 網目の全部の線を幕にすると混み合うので、網目の 3 つ分くらいの大きさのまだらで、幕を出す所を半分ほどにする（形の変化と一緒にゆっくり動く）
    float sheetOn = smoothstep(-0.15, 0.35, snoise(vec3(q / (3.0 * uShimShape.x), 0.15 * ts)));
    return mix(uCurtLook.z, 1.0, sheetOn * (1.0 - smoothstep(sw.x, sw.x + sw.y + b, e)) * wE / (wE + 0.5 * b));
  }
  vec2 az = curtAz();
  vec2 uv = vec2(dot(q, vec2(-az.y, az.x)) / uCurtShape.y, dot(q, az)) / uCurtShape.x;
  float t = uCurtLook.w;
  float n = snoise(vec3(uv, t));
  return mix(uCurtLook.z, 1.0, smoothstep(uCurtShape.z - uCurtShape.w, uCurtShape.z + uCurtShape.w, n));
}
// 点 p に届く日差しの、雲を通り抜ける割合（I の光のカーテンを除く）
float cloudOnly(vec3 p) {
  if (uCloudOn == 0 || uCloudShadow == 0 || uSunDir.y <= 0.0) return 1.0;
  float t = (uCloudY - p.y) / max(uSunDir.y, 0.02);
  return 1.0 - uCloudOpacity * cloudDensity(p.xz + uSunDir.xz * t, 3);
}
// 点 p（面の上）に届く日差しの、雲と I の光のカーテンを通り抜ける割合。H 主体で融合するときは、面にカーテンの影を出さない
float cloudTrans(vec3 p) {
  return (uCurtFuse > 1.5 || curtAbove() ? 1.0 : curtainMask(p)) * cloudOnly(p);
}
// 海・水盤に映るきらめきに掛ける、雲の通り抜け（uGlintCloud で弱め方を変える。0 で雲があっても弱めない）
float glintTrans(vec3 p) { return mix(1.0, cloudTrans(p), uGlintCloud); }
// ---- 灯台の光（夜）。沖の灯台から、水平な円すいの光の帯が回る（上から見て時計回り） ----
// 灯台から向き w へ出る光の強さ（0〜1）：いちばん近い帯の軸からの角度で決まる（ガウス形。縁で約 6%）。帯の向きは (−sin a, 0, cos a)
float lhProfile(vec3 w) {
  float seg = 2.0 * PI / uLhAxis.y;
  float x = atan(-w.x, w.z) - uLhAxis.x + 0.5 * seg;
  float da = x - seg * floor(x / seg) - 0.5 * seg;
  float e = asin(clamp(w.y, -1.0, 1.0));
  float a2 = da * da * (1.0 - w.y * w.y) + e * e;
  return exp(-a2 / (uLhAxis.w * uLhAxis.w));
}
// 点 o から向き d を見たときの、灯台の光：空気のもやで散った光の帯（距離 tMax まで）と、こちらを向いたときの灯火のまぶしさ。
// 帯：灯火から見ると、視線（直線）の上の点は 1 つの平面の中に並び、点までの距離 r と、灯火から見た角度 ψ の間に ds / r² = dψ / h
// （h は灯火から視線までの距離）が成り立つ。なので、もやが散らす光 σ·光度·∫ 帯の強さ / r² ds は、σ·光度 / h × 帯の強さを ψ で足したもの。
// 帯の強さはガウス形なので、帯の軸から平面までの角度で決まる強さ × 平面の中で帯を横切る幅（視線の範囲で切る）で求まる。
// 帯の方を向いて見るほど（光が目に向かって進むほど）、もやは前に強く散らすので明るい
vec3 lighthouseSky(vec3 o, vec3 d, float tMax) {
  if (uLhOn <= 0.0) return vec3(0.0);
  vec3 col = vec3(0.0);
  vec3 w0 = o - uLhPos;
  float r0 = length(w0);
  vec3 a0 = w0 / r0;                       // 灯火から見た、視線の始まりの向き
  vec3 perp = d - a0 * dot(a0, d);
  float pl = length(perp);
  float h = max(r0 * pl, 0.5);             // 灯火から視線までの距離
  if (pl > 1e-6) {
    vec3 e2 = perp / pl;                   // 平面の中で、視線の進む側の向き
    vec3 m = cross(a0, e2);                // 平面に垂直な向き
    vec3 aEnd = normalize(w0 + d * min(tMax, 1e6));
    float psiEnd = atan(dot(aEnd, e2), dot(aEnd, a0));
    float sb2 = uLhAxis.w * uLhAxis.w;
    float seg = 2.0 * PI / uLhAxis.y;
    for (int k = 0; k < 4; k++) {
      if (float(k) >= uLhAxis.y) break;
      float a = uLhAxis.x + seg * float(k);
      vec3 b = vec3(-sin(a), 0.0, cos(a));
      float mb = dot(m, b);
      float psiB = atan(dot(b, e2), dot(b, a0));
      // 平面の中で帯を横切る割合（ガウスの積分。erf を tanh で近似し、引数は大きすぎないように切る）
      float x0 = clamp(-psiB / uLhAxis.w, -4.0, 4.0), x1 = clamp((psiEnd - psiB) / uLhAxis.w, -4.0, 4.0);
      float frac = 0.5 * (tanh(1.2 * x1) - tanh(1.2 * x0));
      if (frac <= 1e-4) continue;
      // 帯が視線と交わる所までの距離（もやで遠い所ほどかすむ）
      float c = dot(b, a0), sn = dot(b, e2), d1 = dot(d, a0), d2 = dot(d, e2);
      float den = d2 * c - d1 * sn;
      float sB = den > 1e-6 ? clamp(r0 * sn / den, 0.0, tMax) : 0.0;
      float ph = 0.4 + 3.0 * pow(max(-dot(d, b), 0.0), 12.0);
      col += uLhI * (uLhLook.x * ph / h * exp(-mb * mb / sb2) * 1.772 * uLhAxis.w * frac * exp(-sB / uLhLook.z));
    }
  }
  // 灯火：帯がこちらを向いているほど明るい（向いていなくても、かすかに見える）。芯は画素の大きさ、まわりに約 2° のにじみ
  vec3 tl = uLhPos - o;
  float dl2 = dot(tl, tl);
  vec3 wl = tl * inversesqrt(dl2);
  float ang = length(d - wl);
  float core = max(1.5 * uPixAngle, 3e-4);
  float lamp = exp(-ang * ang / (core * core)) / (PI * core * core) + uLhLook.y * exp(-ang * ang / 4e-4) / (PI * 4e-4);
  return col + uLhI / dl2 * (0.02 + lhProfile(-wl)) * lamp;
}
// ---- 窓越しに直接見える空の雲（描き方を選べる。docs/clouds.md）----
// 照り返し・映り込み・雲の影は、どの描き方でも下の cloudySky の軽い計算（2D ノイズ）。選んだ描き方は、窓越しに直接見える空の画素だけで
// 計算し（gCloudHQ）、1 画素に 1 回だけ求めて、画素の中の 4 点で使い回す（gCloudDone）。値は rgb = 雲が足す光、a = 雲を通り抜ける割合
bool gCloudHQ = false;
bool gCloudDone = false;
vec4 gCloudVal = vec4(0.0, 0.0, 0.0, 1.0);
float gJit = 0.5; // 画素ごとのずらし（0〜1。立体の雲の歩きはじめをずらし、縞を出さない）
// #cloudany
vec3 cloudAmbient() { return 0.5 * (uSkyTop + uSkyBottom); }
float cloudHG(float c, float g) { float g2 = g * g; return (1.0 - g2) / (4.0 * PI * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5)); }
// 太陽の向きへの散り方（前に強く散り、少し後ろにも。どの向きにも同じに散るときを 1 とした倍率、3 まで）
float cloudPhase(float c) { return min(3.0, 4.0 * PI * (0.7 * cloudHG(c, 0.6) + 0.3 * cloudHG(c, -0.25))); }

// 雲の塊の模様（ビロウ）：ノイズの絶対値を反転すると、丸い塊がつながった形（積雲のもこもこ）になる。ゆがめて（domain warp）まっすぐな縁をなくす
float cloudLumps(vec2 q, vec3 off, bool cheap) {
  vec2 qq = q + off.xy;
  vec2 w = cheap ? vec2(0.0) : 0.3 * vec2(snoise(vec3(qq * 1.7, off.z)), snoise(vec3(qq * 1.7 + 5.2, off.z)));
  float b = 0.0, a = 0.5, f = 3.0, n = 0.0;
  for (int i = 0; i < 3; i++) {
    if (cheap && i > 0) break;
    b += a * (1.0 - abs(snoise(vec3((qq + w) * f, off.z * 1.5 + float(i) * 3.1))));
    n += a;
    f *= 2.1;
    a *= 0.5;
  }
  return b / n;
}
// 雲の厚み（0〜1）：広がりの模様（2D の雲・雲の影と同じ）を、塊の模様で崩す。cheap は粗い計算（光の通り抜けを調べる所）
float cloudThick(vec2 xz, bool cheap) {
  vec2 q = xz * uCloudScale;
  float d = cloudField(q, cheap ? 2 : 4);
  float b = cloudLumps(q, uCloudOffA, cheap);
  if (uCloudBlend > 0.0) b = mix(b, cloudLumps(q, uCloudOffB, cheap), uCloudBlend);
  float th = 0.8 - 0.6 * uCloudAmount;
  return clamp((d + 0.28 * (b - 0.65) - th) / 0.3, 0.0, 1.0);
}
// 雲の明るさ：太陽の光（sunlit = 雲の中を通り抜けて届く割合）と空の光。厚い所（雲の底）は空の光が届きにくく、青みのある灰色
vec3 cloudLight(vec3 d, float sunlit, float thick) {
  return uSunE * (0.35 * sunlit * cloudPhase(dot(d, uSunDir))) + cloudAmbient() * mix(1.05, 0.55, thick);
}
// 高い所の筋雲（巻雲）：雲の高さの 4 倍に、一方向に長く伸ばしてゆがめた筋の模様。雲の量（cloudVol.w）で濃さを決める
vec4 cloudCirrus(vec3 o, vec3 d) {
  if (uCloudVol.w <= 0.0) return vec4(0.0, 0.0, 0.0, 1.0);
  float fade = smoothstep(0.02, 0.25, d.y);
  vec2 xz = o.xz + d.xz * ((uCloudY * 4.0 - o.y) / max(d.y, 1e-3));
  vec2 q = xz * uCloudScale * 0.35 + uCloudOffA.xy * 0.5;
  float z = uCloudOffA.z * 0.4;
  // 筋雲のある所（まばら。空の一部だけ）
  float cirPatch = smoothstep(0.35, 0.8, 0.5 + 0.5 * snoise(vec3(q * 0.4 + 9.1, z)));
  if (cirPatch <= 0.0) return vec4(0.0, 0.0, 0.0, 1.0);
  // 刷毛でなでたような筋：一方向に伸ばしたノイズを大きくゆがめて扇のように広げ、濃い所だけを残す。細かい刷毛目を少し重ねる
  vec2 w = 0.9 * vec2(snoise(vec3(q * 0.6, z)), snoise(vec3(q * 0.6 + 3.3, z)));
  vec2 r = (q + w) * vec2(0.7, 4.5);
  float f = 0.6 * snoise(vec3(r, z)) + 0.3 * snoise(vec3(r * vec2(2.0, 2.5) + 1.7, z)) + 0.1 * snoise(vec3(r * vec2(4.0, 6.0) + 3.1, z));
  // 筋の太さ（uCirrusW）：残す濃さの下限を上げるほど、筋は細く薄くなる（0.5 で前と同じ）
  float lo = 0.1 + (0.5 - uCirrusW) * 0.8;
  float fib = smoothstep(lo, lo + 0.6 * (0.4 + 1.2 * uCirrusW), f) * (0.75 + 0.25 * (1.0 - abs(snoise(vec3(r * vec2(1.0, 4.0) + 7.7, z)))));
  float a = 0.45 * uCloudVol.w * cirPatch * fib * fade;
  float c = max(dot(d, uSunDir), 0.0);
  return vec4((uSunE * (0.25 + 0.6 * pow(c, 4.0)) + 1.1 * cloudAmbient()) * a, 1.0 - a);
}
// 奥の層（back）の手前に、手前の層（front）を重ねる
vec4 cloudOver(vec4 front, vec4 back) { return vec4(back.rgb * front.a + front.rgb, back.a * front.a); }
// #end

// #cloudlit
// 段階 2：2D の雲＋光のふり。厚みの模様の上の 1 点で、太陽の方へずらした 2 か所の厚みを、日差しが雲の中を通る道のりとみなす
vec4 cloudLit(vec3 o, vec3 d) {
  float fade = smoothstep(0.02, 0.2, d.y);
  vec2 xz = o.xz + d.xz * ((uCloudY - o.y) / max(d.y, 1e-3));
  float th0 = cloudThick(xz, false);
  float a = uCloudOpacity * smoothstep(0.0, 0.45, th0) * fade; // 縁はやわらかく透ける
  vec2 sd = uSunDir.xz / max(length(uSunDir.xz), 1e-3);
  float e = (0.04 + 0.06 * length(uSunDir.xz)) / uCloudScale;
  float od = 0.6 * th0 + cloudThick(xz + sd * e, true) + 0.5 * cloudThick(xz + sd * (2.0 * e), true);
  vec4 low = vec4(cloudLight(d, exp(-2.0 * od), th0) * a, 1.0 - a);
  return cloudOver(low, cloudCirrus(o, d));
}
// #end

// #cloudvol
// 段階 3〜5：立体の雲。ゲームの作り方（Horizon Zero Dawn の Schneider 2015・2017）に合わせる：
//   天気の地図（2D）：広がり（雲の影と同じ模様）と雲の種類（0 = 層雲：低く平ら、1 = 積雲：底が平らで高く盛り上がる）
//   → 種類ごとの高さの形 → 形の模様（Perlin-Worley：なめらかなノイズを、塊の模様（Worley の代わりのビロウ）で崩す）
//   → 広がりで削る（remap）→ 細かい模様で縁を崩す（下は筋っぽく、上はもこもこ）
float cloudRemap(float v, float lo, float hi, float a, float b) { return a + (v - lo) / max(hi - lo, 1e-4) * (b - a); }
float cloudDen(vec3 p, bool cheap, bool detail) {
  float h = (p.y - uCloudY) / uCloudVol.x;
  if (h <= 0.0 || h >= 1.0) return 0.0;
  // 天気の地図：広がり（2D の雲と同じ模様を、境目をなだらかにして）と雲の種類
  vec2 q = p.xz * uCloudScale;
  float th = 0.8 - 0.6 * uCloudAmount;
  float cov = smoothstep(th - 0.12, th + 0.15, cloudField(q, cheap ? 2 : 3));
  if (cov <= 0.001) return 0.0;
  float type = smoothstep(-0.5, 0.5, snoise(vec3(q * 0.35 + uCloudOffA.xy * 0.35 + 11.3, uCloudOffA.z * 0.3)));
  // 種類ごとの高さの形（層雲は薄く、積雲は底が平らで高い）
  float strat = smoothstep(0.0, 0.05, h) * (1.0 - smoothstep(0.12, 0.3, h));
  float cumu = smoothstep(0.0, 0.07, h) * (1.0 - smoothstep(0.4, 0.95, h));
  float hg = mix(strat, cumu, type);
  // 形の模様（Perlin-Worley）：なめらかなノイズを、塊の模様で崩す（丸い塊がつながった、積雲らしい輪郭）
  float worley = cloudLumps(q * 1.3, uCloudOffA, cheap);
  float perlin = 0.5 + 0.5 * cloudSum(q * 2.0 + 3.7, uCloudOffA, cheap ? 1 : 2);
  float shape = clamp(cloudRemap(perlin, worley - 1.0, 1.0, 0.0, 1.0), 0.0, 1.0);
  // 広がりで削る（広がりの薄い所ほど、形の濃い所だけが残る）
  float den = clamp(cloudRemap(shape * hg, 1.0 - cov, 1.0, 0.0, 1.0), 0.0, 1.0) * cov;
  if (detail && den > 0.0) {
    // 細かい模様で縁を崩す：下は筋っぽく（反転した塊）、上はもこもこ（塊）
    vec3 f = vec3(q * 7.0 + uCloudOffA.xy * 7.0, h * 4.0 + uCloudOffA.z * 2.0);
    float hf = 0.65 * (1.0 - abs(snoise(f))) + 0.35 * (1.0 - abs(snoise(f * 2.3 + 1.7)));
    hf = mix(1.0 - hf, hf, clamp(h * 6.0, 0.0, 1.0));
    den = clamp(cloudRemap(den, hf * 0.55 * uCloudVol.z, 1.0, 0.0, 1.0), 0.0, 1.0);
  }
  return den;
}
vec4 cloudVolume(vec3 o, vec3 d) {
  int mode = int(uCloudMode + 0.5); // 2 = 簡単な立体、3 = ボリューム、4 = ボリューム＋多重散乱
  float fade = smoothstep(0.02, 0.2, d.y) * uCloudOpacity;
  float ta = max((uCloudY - o.y) / d.y, 0.0), tb = (uCloudY + uCloudVol.x - o.y) / d.y;
  vec4 cir = cloudCirrus(o, d);
  if (tb <= ta) return cir; // 雲の層より上にいる
  float len = min(tb - ta, uCloudVol.x * 4.0); // 地平線の近くは雲の中の道のりが長くなりすぎるので、厚さの 4 倍まで
  int n = mode == 2 ? (uCloudPerf.y > 0.5 ? 8 : 12) : int(uCloudVol.y + 0.5);
  int nl = mode == 2 ? 2 : 4;
  bool detail = mode >= 3;
  float dt = len / float(n);
  const float K = 0.035; // 濃さ 1 のとき、1 m あたりに消える割合
  float cosT = dot(d, uSunDir);
  float lstep = uCloudVol.x * (mode == 2 ? 0.3 : 0.18);
  // 粉のような見え方（Beer-Powder。Schneider 2015）：太陽と反対の側から見るときほど、太陽を向いた縁が暗い
  float pw = 0.5 * (1.0 - max(cosT, 0.0));
  vec3 L = vec3(0.0);
  float T = 1.0;
  for (int i = 0; i < 64; i++) {
    if (i >= n) break;
    vec3 p = o + d * (ta + (float(i) + gJit) * dt);
    float den = cloudDen(p, false, detail);
    if (den < 0.003) continue;
    float od = 0.0;
    for (int k = 0; k < 4; k++) {
      if (k >= nl) break;
      od += cloudDen(p + uSunDir * ((float(k) + 0.5) * lstep), true, false);
    }
    od *= K * lstep;
    float hgt = (p.y - uCloudY) / uCloudVol.x;
    vec3 Ls;
    if (mode == 4) {
      // 多重散乱の近似（Wrenninge 2013）：消え方・前への散り方を弱めた光を 3 段重ねる（雲の中まで明るく白い）。
      // 太陽を向いた縁は少し暗くする（粉のような見え方。Schneider 2015）
      float sum = 0.0, a = 1.0, b = 1.0, c = 1.0;
      for (int j = 0; j < 3; j++) {
        sum += a * exp(-od * b) * cloudPhase(cosT * c);
        a *= 0.5; b *= 0.4; c *= 0.6;
      }
      float powder = 1.0 - exp(-2.0 * od - den * 0.5);
      Ls = uSunE * (0.35 * sum * mix(1.0, powder, pw)) + cloudAmbient() * (0.55 + 0.5 * hgt);
    } else {
      float powder = 1.0 - exp(-2.0 * od - den * 0.5);
      Ls = uSunE * (0.35 * exp(-od) * cloudPhase(cosT) * mix(1.0, powder, pw)) + cloudAmbient() * (0.5 + 0.5 * hgt);
    }
    float dT = exp(-K * den * dt);
    L += T * Ls * (1.0 - dT);
    T *= dT;
    if (T < 0.02) break;
  }
  return cloudOver(vec4(L * fade, mix(1.0, T, fade)), cir);
}
// #end

// 選んだ描き方（光のふり・立体）で求めた雲：rgb = 雲が足す光、a = 雲を通り抜ける割合
vec4 cloudChosen(vec3 o, vec3 d) {
  vec4 v = vec4(0.0, 0.0, 0.0, 1.0);
  if (uCloudOn == 0 || d.y <= 0.0) return v;
  // #cloudlit
  v = cloudLit(o, d);
  // #end
  // #cloudvol
  v = cloudVolume(o, d);
  // #end
  return v;
}

// 雲のある空：点 o から向き d（上向き）に見える空の明るさ（灯台の光も足す）
vec3 cloudySky(vec3 o, vec3 d) {
  vec3 sky = skyRadiance(d) + lighthouseSky(o, d, 1e9);
  if (uCloudOn == 0 || d.y <= 0.0) return sky;
  // 窓越しに直接見える空：選んだ描き方（1 画素に 1 回だけ求める）
  if (gCloudHQ && uCloudMode > 0.5) {
    // 選んだ描き方のコードだけをシェーダーに入れる（使わない描き方のコードがあるだけで、雲を出さないときも 1 フレームが約 1.3ms 遅くなった）
    if (!gCloudDone) {
      gCloudVal = cloudChosen(o, d);
      gCloudDone = true;
    }
    return sky * gCloudVal.a + gCloudVal.rgb;
  }
  float t = (uCloudY - o.y) / max(d.y, 1e-3);
  float dens = cloudDensity(o.xz + d.xz * t, 5);
  // 地平線に近い雲は遠すぎて、空気でかすむ
  float alpha = uCloudOpacity * dens * smoothstep(0.02, 0.2, d.y);
  // 雲の明るさ：日差しを受けて白く光り（太陽に近い向きほど明るい：前方散乱）、厚い所ほど暗い。空の光も受ける
  float fwd = pow(max(dot(d, uSunDir), 0.0), 6.0);
  vec3 lit = uSunE * (0.16 + 0.6 * fwd) * (1.0 - 0.45 * dens) + 0.5 * (uSkyTop + uSkyBottom);
  return mix(sky, lit, alpha);
}

// スクリーンに映した映像が出す光（放射輝度）。lod < 0 なら画面の画素の大きさに合わせてぼかす
vec3 screenLight(int face, vec3 p, float lod) {
  if (uScreenOn == 0 || !onScreen(face, p)) return vec3(0.0);
  vec2 uv = vec2((p.x - uScreenRect.x) / (uScreenRect.y - uScreenRect.x), (p.y - uScreenRect.z) / (uScreenRect.w - uScreenRect.z));
  vec3 c = lod < 0.0 ? texture(uScreenTex, uv).rgb : textureLod(uScreenTex, uv, lod).rgb;
  c = clamp(c, uScreenOut.x, uScreenOut.y);
  return uScreenGain * pow(c, vec3(2.2)); // 映像の色（sRGB）→ 光の強さ（線形）
}

// 太陽の円盤に向かう向きほど強い、鋭い山（水面に映る太陽のきらめき）。面積で割ってあるので、放射照度を掛けると放射輝度になる
float sunLobe(vec3 r) {
  return pow(max(dot(r, uSunDir), 0.0), 3000.0) * (3002.0 / (2.0 * PI));
}

// 窓から見える月（夜）。本物の見かけの大きさ（× 倍率）の円盤で、本物の月のときは太陽の向きから満ち欠けの形を決める
// （月の球の、太陽を向いた半分が光る）。表面の暗い所（海）は月の球の上のノイズで薄く描き、影の側は地球照でかすかに見える。
// 明るさは本物どおりだと白く飛ぶので、露出に合わせて模様が見える値にしている（core.ts）。雲がかかると隠れる
vec3 moonDisk(vec3 o, vec3 d) {
  if (uMoonDisk.x < 0.5) return vec3(0.0);
  vec3 m = uSunDir;
  float c = dot(d, m);
  if (c <= 0.0) return vec3(0.0);
  float sr = uMoonDisk.y;
  vec3 q = (d - m * c) / sr; // 円盤の上の位置（縁が 1）
  float r = length(q);
  float aa = max(uPixAngle / sr, 0.03);
  float edge = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
  if (edge <= 0.0) return vec3(0.0);
  vec3 n = q - m * sqrt(max(0.0, 1.0 - r * r)); // 月の球の、こちらを向いた面の向き
  float lit = uMoonDisk.z > 0.5 ? smoothstep(-0.04, 0.04, dot(n, uMoonSunDir)) : 1.0;
  vec3 up = vec3(0.0, 1.0, 0.0) - m * m.y;
  up = dot(up, up) > 1e-6 ? normalize(up) : vec3(0.0, 0.0, -1.0);
  vec3 s = vec3(dot(n, cross(m, up)), dot(n, up), -dot(n, m)); // 月の球の上の座標（上 = 空の上の向き）
  float mare = smoothstep(0.05, 0.45, snoise(s * 1.7 + vec3(3.1, 1.7, 0.4)));
  float tex = (1.0 - 0.4 * mare) * (0.93 + 0.07 * snoise(s * 9.0));
  return uMoonDiskL * (edge * mix(0.002, tex, lit) * cloudTrans(o));
}

// 星空（夜）。窓・ガラス越しに見える空に星を描く（部屋を照らす光には入れない）。
// 向き d を赤道座標にして天球を立方体の 6 面に分け、区切りごとに星を 1 つ置く。星は 1 画素ほどのぼけた点。
//   本物の星の並び（uStarC.x = 1）：星空の画像の星の表（1 面 SKY_N × SKY_N）を、光線の向きの区切りとまわり 3 つだけ読む。
//     星座の線・天の川は、同じ画像の赤経・赤緯の地図を 1 回読む
//   計算で作った星：1 面を uStars.y × uStars.y に区切り、でたらめな位置・明るさ・色の星（本物の並びのときは暗い星として足す）
// 地平線の近くは暗く、雲がかかると隠れる
const int SKY_N = 128;
const int SKY_WI = 2048;
const float SKY_W = 2048.0;
const float SKY_MAP_H = 1024.0;
const float SKY_H = 1072.0;
uint starMix(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
// 星の色：色指数 B−V（−0.3 で青白、0.6 で白、1.5 で橙）
vec3 starColor(float bv) {
  return bv < 0.6 ? mix(vec3(0.72, 0.82, 1.0), vec3(1.0, 0.97, 0.92), clamp((bv + 0.3) / 0.9, 0.0, 1.0))
                  : mix(vec3(1.0, 0.97, 0.92), vec3(1.0, 0.72, 0.48), clamp((bv - 0.6) / 1.0, 0.0, 1.0));
}
// 本物の星 1 つ（区切り c の星。なければ 0）
vec3 catalogStar(ivec2 c, int face, vec2 g, float ang, float sz) {
  if (any(lessThan(c, ivec2(0))) || any(greaterThanEqual(c, ivec2(SKY_N)))) return vec3(0.0);
  int i = (face * SKY_N + c.y) * SKY_N + c.x;
  vec4 t = texelFetch(uSkyTex, ivec2(i % SKY_WI, int(SKY_MAP_H) + i / SKY_WI), 0);
  if (t.z <= 0.0) return vec3(0.0);
  vec2 q = (g - vec2(c) - 0.5 - t.xy) * ang;
  float spot = exp(-dot(q, q) / (sz * sz));
  float r = float(starMix(uint(i)) & 65535u) / 65535.0;
  float tw = max(0.0, 1.0 + uStars.z * sin(uStars.w * (5.0 + 9.0 * r) + 40.0 * r));
  return starColor(t.w) * (t.z * spot * tw);
}
vec3 starField(vec3 o, vec3 d) {
  if (uStars.x <= 0.0 || d.y <= 0.0) return vec3(0.0);
  vec3 e = vec3(dot(d, uStarX), dot(d, uStarY), dot(d, uStarZ));
  vec3 a = abs(e);
  vec2 uv; uint face;
  if (a.x >= a.y && a.x >= a.z) { uv = e.yz / a.x; face = e.x > 0.0 ? 0u : 1u; }
  else if (a.y >= a.z) { uv = e.xz / a.y; face = e.y > 0.0 ? 2u : 3u; }
  else { uv = e.xy / a.z; face = e.z > 0.0 ? 4u : 5u; }
  float sz = max(uPixAngle, 2e-4) * 0.75;
  float tw = 1.5 - d.y; // またたきは地平線の近くほど強い
  vec3 sum = vec3(0.0);
  // 計算で作った星
  if (uStarC.w > 0.0) {
    float N = uStars.y;
    vec2 g = (uv * 0.5 + 0.5) * N;
    vec2 c = min(floor(g), vec2(N - 1.0));
    uint h = starMix(uint(c.x) + 4096u * (uint(c.y) + 4096u * face));
    uint h2 = starMix(h);
    uint h3 = starMix(h2);
    vec2 sp = 0.2 + 0.6 * vec2(float(h & 65535u), float(h >> 16u)) / 65535.0; // 区切りの中の星の位置
    float r1 = float(h2 & 65535u) / 65535.0;
    float r2 = float(h2 >> 16u) / 65535.0;
    float r3 = float(h3 & 65535u) / 65535.0;
    float ang = 2.0 / (N * (1.0 + dot(uv, uv))); // 区切り 1 つの見込む角度（ラジアン、おおよそ）
    vec2 q = (g - c - sp) * ang;
    float spot = exp(-dot(q, q) / (sz * sz));
    float b = pow(r1, 16.0); // 明るさ：ほとんどは暗く、明るい星は少ない
    b *= max(0.0, 1.0 + uStars.z * tw * sin(uStars.w * (5.0 + 9.0 * r2) + 40.0 * r3));
    vec3 col = mix(vec3(1.0, 0.82, 0.66), vec3(0.78, 0.87, 1.0), r2); // 星の色（赤みから青白まで）
    sum += col * (uStarC.w * b * spot);
  }
  if (uStarC.x > 0.0) {
    // 本物の星：光線の向きの区切りと、いちばん近い角の側の 3 つ（区切りの境の星が欠けないように）
    float N = float(SKY_N);
    vec2 g = (uv * 0.5 + 0.5) * N;
    ivec2 c = ivec2(min(floor(g), vec2(N - 1.0)));
    ivec2 s = ivec2(lessThan(g - vec2(c), vec2(0.5))) * -2 + 1;
    float ang = 2.0 / (N * (1.0 + dot(uv, uv)));
    int f = int(face);
    vec3 st = catalogStar(c, f, g, ang, sz) + catalogStar(c + ivec2(s.x, 0), f, g, ang, sz)
      + catalogStar(c + ivec2(0, s.y), f, g, ang, sz) + catalogStar(c + s, f, g, ang, sz);
    sum += st * mix(1.0, tw, 0.5);
    // 星座の線・天の川：赤経・赤緯の地図を読む
    if (uStarC.y > 0.0 || uStarC.z > 0.0) {
      float ra = atan(e.y, e.x) * (0.5 / PI);
      float dec = asin(clamp(e.z, -1.0, 1.0)) / PI + 0.5;
      vec2 t = vec2(clamp(fract(ra) * SKY_W, 0.5, SKY_W - 0.5) / SKY_W, clamp(dec * SKY_MAP_H, 0.5, SKY_MAP_H - 0.5) / SKY_H);
      vec2 m = textureLod(uSkyTex, t, 0.0).xy;
      float line = 1.0 - smoothstep(0.6, 1.4, m.y * (PI / 180.0) / max(uPixAngle, 2e-4));
      sum += vec3(0.45, 0.62, 1.0) * (uStarC.y * 0.05 * line) + vec3(0.86, 0.88, 1.0) * (uStarC.z * 0.06 * m.x);
    }
  }
  return uStarL * sum * (smoothstep(0.0, 0.25, d.y) * cloudTrans(o));
}
// 窓から見える夜空の光：月の円盤と星
vec3 nightLights(vec3 o, vec3 d) { return moonDisk(o, d) + starField(o, d); }
// 窓・ガラス越しに直接見える太陽の円盤（本物の見かけの大きさ 0.53°）と、まわりのにじみ。昼だけ（夜の光の向きは月なので描かない）。
// 円盤は露出をかけると白く飛ぶ明るさ（太陽の光 ÷ 円盤の大きさ）。雲：選んだ雲の描き方の画素ではその雲を通り抜ける割合、
// ほかは 2D の雲の模様で、見えている雲と同じように隠す
float skyCloudTrans(vec3 o, vec3 d) {
  if (uCloudOn == 0 || d.y <= 0.0) return 1.0;
  if (gCloudDone && uCloudMode > 0.5) return gCloudVal.a;
  float t = (uCloudY - o.y) / max(d.y, 1e-3);
  return 1.0 - uCloudOpacity * cloudDensity(o.xz + d.xz * t, 5) * smoothstep(0.02, 0.2, d.y);
}
vec3 sunDisk(vec3 o, vec3 d) {
  if (uSunDiskOn < 0.5) return vec3(0.0);
  float c = dot(d, uSunDir);
  if (c < 0.996) return vec3(0.0);
  float ang = sqrt(max(2.0 * (1.0 - c), 0.0)); // 太陽の中心からの角度（rad）
  float r = uSunSinR;
  float aa = max(uPixAngle, 0.15 * r);
  float disk = (1.0 - smoothstep(r - aa, r + aa, ang)) / (PI * r * r);
  float glow = 2.0 * exp(-ang * ang / (9.0 * r * r)) + 0.4 * exp(-ang / 0.02);
  // 地平線の下に沈んだ分は隠れる（海・地面の向こう）
  return uSunE * ((disk + glow) * smoothstep(-0.003, 0.003, d.y) * skyCloudTrans(o, d));
}

// 窓の外の海：点 o から向き d（下向き）で見た水面の明るさ。空の映り込み・太陽のきらめき・水の色を、反射の割合で混ぜる
// 海面の太陽のきらめき（マイクロファセット）。n は描いた波の向き、m2 は描ききれない細かい波の傾きの 2 乗平均（粗さ）。
// 細かい傾きの分布を Beckmann 分布とし、太陽の向き l と視線 v の中間の向き h を向いた細かい面の割合で光らせる。
// 粗いほど、きらめきが広い帯になって暗くなる（光の量は同じ）
float seaGlintL(vec3 n, vec3 v, float m2, vec3 l) {
  float nl = dot(n, l);
  if (l.y <= 0.0 || nl <= 0.0) return 0.0;
  vec3 h = normalize(v + l);
  float nh = max(dot(n, h), 1e-3);
  float c2 = nh * nh;
  float D = exp(-(1.0 - c2) / (c2 * m2)) / (PI * m2 * c2 * c2);
  return fresnelWater(dot(h, v)) * D / (4.0 * max(dot(n, v), 0.05));
}
float seaGlint(vec3 n, vec3 v, float m2) { return seaGlintL(n, v, m2, uSeaGlintDir); }
vec3 seaRadiance(vec3 o, vec3 d) {
  float t = (uSeaY - o.y) / min(d.y, -1e-4);
  vec3 dl = d; // 当たった所の水面から見た視線（地球の丸みで、水面の水平が少し傾く）
  if (uSeaHorizon > 0.5) {
    // 地球の丸み：見下ろす角度 a、目の高さ h の視線は、t²/(2R) − a·t + h = 0 で丸い海面に当たる。
    // a² < 2h/R なら水平線より上（空）。当たった所では、水面の水平に対して √(a² − 2h/R) の角度で見下ろす
    float h = max(o.y - uSeaY, 0.01);
    float a = -d.y;
    float disc = a * a - 2.0 * h / EARTH_R;
    if (disc <= 0.0) return cloudySky(o, d);
    t = 2.0 * h / (a + sqrt(disc));
    dl = normalize(vec3(d.x, -sqrt(disc), d.z));
  }
  vec3 x = o + d * t;
  // 画素の大きさ（水面の上で m）。斜めに見るほど奥行きの向きに伸びる
  float fw = t * uPixAngle / sqrt(max(-d.y, 1e-3));
  vec4 sw = seaSurface(x.xz, fw);
  vec3 n = waveNormal(sw.xyz);
  vec3 v = -dl;
  float cv = dot(v, n);
  vec3 r = reflect(dl, n);
  r.y = abs(r.y);
  if (uSeaHorizon > 0.5) {
    // 遠くの消した波の傾き（sw.w）と細かい粗さ：浅い角度で見ても、見えている波の面はこちらへ傾いている。
    // 視線の向きの傾きのばらつき σ² ≒ 全体の半分。見えている面の平均の cos ≒ √(cos² + 1.5σ²)（真横から見ると約 1.2σ）。
    // 映す割合はその角度のフレネル、映る空はその面で跳ね返る向き（高さ ≒ 2·cos − 見下ろす角度）
    float s2 = 0.5 * (uSeaLook.x + sw.w);
    cv = sqrt(cv * cv + 1.5 * s2);
    r.y = max(r.y, 2.0 * cv + dl.y);
    r = normalize(r);
  }
  float F = fresnelWater(cv);
  // 水の中の色：波の山（薄い所）は日差しが透けて緑がかる。太陽の方を見ているほど強い
  float crest = clamp(sw.x / (0.03 * uWaveAmp + 1e-4), 0.0, 1.0);
  vec2 dh = normalize(d.xz + 1e-6), sh = normalize(uSunDir.xz + 1e-6);
  float toward = pow(0.5 + 0.5 * dot(dh, sh), 4.0);
  vec3 body = uSeaBody + uSunE * (vec3(0.02, 0.09, 0.07) * (uSeaLook.y * crest * (0.25 + toward) * max(uSunDir.y, 0.0)));
  bool hq = gCloudHQ;
  gCloudHQ = false; // 海に映る空は、どの雲の描き方でも軽い計算
  vec3 c = F * cloudySky(x, r) + uSeaGlintE * (seaGlint(n, v, uSeaLook.x + sw.w) * glintTrans(x)) + (1.0 - F) * body;
  gCloudHQ = hq;
  // 灯台の光が当たっている海面のきらめき（帯がこちらを向いたときは、灯火から手前へ光の道ができる）
  if (uLhOn > 0.0) {
    vec3 lv = uLhPos - x;
    float ld2 = dot(lv, lv);
    vec3 lw = lv * inversesqrt(ld2);
    c += uLhI * (lhProfile(-lw) / ld2 * seaGlintL(n, v, uSeaLook.x + sw.w, lw));
  }
  // 遠くはかすんで、地平線の空の色に近づく。海面までの空気で散った灯台の光の帯を足す
  return mix(c, skyRadiance(normalize(vec3(d.x, 0.02, d.z))), 1.0 - exp(-t / uSeaHaze)) + lighthouseSky(o, d, t);
}

// 窓の外の明るさ：上は空、下は海（オフなら地面）
vec3 outsideRadiance(vec3 o, vec3 d) {
  if (d.y >= 0.0) return cloudySky(o, d);
  return uSeaOn == 1 ? seaRadiance(o, d) : uGround;
}

// 空の光を部屋に取り込む計算用：波やきらめきを平均した明るさ（水面で反射した日差しは、光の揺らぎとして別に数える）
vec3 outsideRadianceAvg(vec3 d) {
  if (d.y >= 0.0) return skyRadiance(d);
  if (uSeaOn == 0) return uGround;
  float F = fresnelWater(-d.y);
  return F * skyRadiance(vec3(d.x, -d.y, d.z)) + (1.0 - F) * uSeaBody;
}

// 太陽の円盤の中の向き（u は 0〜1 の 2 つの値。円盤内に一様）
vec3 sunDirAt(vec2 u) {
  float r = sqrt(u.x) * uSunSinR, phi = 2.0 * PI * u.y;
  vec3 t, b; basis(uSunDir, t, b);
  return normalize(uSunDir + t * r * cos(phi) + b * r * sin(phi));
}

// その向きへの光線が窓を通って外へ出られるか（出られなければ壁の影）
bool seesOutside(vec3 p, vec3 l) {
  // #shell
  if (gExterior) return true;
  // #end
  int f;
  float t = exitRoomSolid(p, l, f);
  return inWindow(f, p + l * t);
}
// I を真上の別の光にしたとき：点 p に真上から光が届くか（すり抜けるなら天井・壁があっても届く。窓・ガラスを通る所だけなら、真上に外が見えるか）
bool curtReach(vec3 p) { return uCurtSrc.y > 0.5 || seesOutside(p, vec3(0.0, 1.0, 0.0)); }
// I を真上の別の光にしたとき、面の点 p（向き n）が受ける光。カーテンの模様の所だけ明るい（カーテンの外は「カーテンの外に残る日差し」の割合）。H 主体で融合するときは模様を出さない
vec3 curtainLightAvg(vec3 p, vec3 n) {
  if (uCurtOn < 0.5 || n.y <= 0.0 || !curtReach(p)) return vec3(0.0);
  return uCurtE * ((uCurtFuse > 1.5 ? 1.0 : curtSheetAvg()) * n.y);
}
vec3 curtainLightBase(vec3 p, vec3 n) {
  if (uCurtOn < 0.5 || !curtAbove() || n.y <= 0.0) return vec3(0.0);
  float m = uCurtFuse > 1.5 ? 1.0 : curtainMask(p);
  if (m <= 0.002 || !curtReach(p)) return vec3(0.0);
  return uCurtE * (m * n.y);
}


// #shell
// 曲面の部屋のカメラの光線。カメラが部屋の中にないときは、建物全体を囲む箱に入ってから、部材の中かの値 f で進み（f が面までのおおよその距離なので、その 0.6 倍ずつ）、
// 部材に当たればその外側の面、開口から部屋の中に入ればそこから今までどおり追う
bool shellPrimary(vec3 o, vec3 d, out int face, out vec3 p) {
  gExterior = false;
  if (!shellInterior(o)) {
    vec3 dd = safeDir(d);
    // 建物全体を囲む箱と部屋の箱（床より下の水盤を含む）を合わせた箱
    vec3 t0 = (min(uShellBoxLo.xyz, uRoomMin) - o) / dd, t1 = (max(uShellBoxHi.xyz, uRoomMax) - o) / dd;
    vec3 tn = min(t0, t1), tf = max(t0, t1);
    float t = max(max(max(tn.x, tn.y), tn.z), 0.0), tFar = min(min(tf.x, tf.y), tf.z);
    // 建物は手前の面（z = 0）より奥にしかないので、手前から見るときは手前の面まで一気に進む（いつものカメラは部屋の手前の外にあり、全部の画素がここを通る）
    if (o.z > 0.0) {
      if (d.z >= 0.0) return false;
      t = max(t, -o.z / d.z + 1e-4); // 手前の面のわずかに奥（部屋の中なら、すぐに部屋の中として追える）
    }
    if (t > tFar) return false;
    // 部屋の箱に入る所。大きく進んで部屋の中を飛び越さないよう（床すれすれに入る光線は、部屋の中を通る区間が短い）、ここで一度止まる
    vec3 r0 = (uRoomMin - o) / dd, r1 = (uRoomMax - o) / dd;
    vec3 rn = min(r0, r1), rf = max(r0, r1);
    float tIn = max(max(rn.x, rn.y), rn.z), tOut = min(min(rf.x, rf.y), rf.z);
    if (tIn > tOut || tOut < t) tIn = -1.0;
    bool entered = false;
    for (int i = 0; i < int(uShellBoxHi.w); i++) {
      vec3 q = o + d * t;
      if (shellInterior(q)) { o = q; entered = true; break; }
      int k;
      float f = shellSolidF(q, k);
      if (f > -2e-3) {
        p = q;
        face = shellOuterFace(q, k);
        gExterior = face >= 1120;
        return true;
      }
      float tn = t + max(-f * 0.6, 0.004);
      t = t < tIn && tn > tIn ? tIn + 1e-4 : tn;
      if (t > tFar) return false;
    }
    if (!entered) return false;
  }
  gPrecise = true;
  float t = exitRoomSolid(o, d, face);
  gPrecise = false;
  p = o + d * t;
  return true;
}
// #end
// 画面の画素（px）を通るカメラの光線が、部屋のどこに当たるか。カメラが部屋の外なら、部屋に入った所から追う
bool primaryHit(vec2 px, out int face, out vec3 p, out vec3 dir) {
  vec2 ndc = px / uRes * 2.0 - 1.0;
  vec4 v = uProjInv * vec4(ndc, 1.0, 1.0);
  vec3 d = normalize((uCamWorld * vec4(v.xyz / v.w, 0.0)).xyz);
  vec3 o = uCamPos;
  dir = d;
  // #shell
  return shellPrimary(o, d, face, p);
  // #end
  bool inside = all(greaterThan(o, uRoomMin)) && all(lessThan(o, uRoomMax));
  if (!inside) {
    vec3 dd = safeDir(d);
    vec3 t0 = (uRoomMin - o) / dd, t1 = (uRoomMax - o) / dd;
    vec3 tn = min(t0, t1), tf = max(t0, t1);
    float tNear = max(max(tn.x, tn.y), tn.z), tFar = min(min(tf.x, tf.y), tf.z);
    if (tNear > tFar || tFar < 0.0) return false;
    o += d * (tNear + 1e-3);
  }
  float t = exitRoomSolid(o, d, face);
  p = o + d * t;
  return true;
}


// 鑑賞者の頭上のスポットライト（点光源 ＋ 円すいの広がり）。最大 MAX_SPOTS 台を足し合わせる。
// 部屋は中に物のない箱なので、部屋の中のどの点にも遮られずに届く
vec3 spotOne(int i, vec3 p, vec3 n) {
  vec3 l = uSpotPos[i] - p;
  float d2 = max(dot(l, l), 1e-4);
  l *= inversesqrt(d2);
  float c = dot(n, l);
  if (c <= 0.0) return vec3(0.0);
  float cone = smoothstep(uSpotCos[i].x, uSpotCos[i].y, dot(-l, uSpotDir[i]));
  return uSpotI[i] * (cone * c / d2);
}
// 全体照明：天井の長方形がむらなく光る面（拡散面光源）。点 p に届く光は、長方形の 4 辺から式で求める（光線を飛ばさないのでざらつかない）。
// 部屋は箱で、光る面は天井の中にあるので、部屋の中のどの面から見ても面全体が手前側にある（遮るものもない）
float ambEdge(vec3 a, vec3 b, vec3 n) {
  vec3 c = cross(a, b);
  float l = length(c);
  return l < 1e-6 ? 0.0 : acos(clamp(dot(a, b), -1.0, 1.0)) * dot(n, c) / l;
}
vec3 ambientIrradiance(vec3 p, vec3 n) {
  if (uAmbL.x + uAmbL.y + uAmbL.z <= 0.0 || p.y > uRoomMax.y - 1e-3) return vec3(0.0);
  float y = uRoomMax.y;
  vec3 v0 = normalize(vec3(uAmbRect.x, y, uAmbRect.z) - p);
  vec3 v1 = normalize(vec3(uAmbRect.y, y, uAmbRect.z) - p);
  vec3 v2 = normalize(vec3(uAmbRect.y, y, uAmbRect.w) - p);
  vec3 v3 = normalize(vec3(uAmbRect.x, y, uAmbRect.w) - p);
  return uAmbL * (0.5 * abs(ambEdge(v0, v1, n) + ambEdge(v1, v2, n) + ambEdge(v2, v3, n) + ambEdge(v3, v0, n)));
}
// 全体照明の光る面そのものの明るさ（目に見える天井パネル。部屋を照らす光は ambientIrradiance で足すので、ここは見え方だけ）
vec3 ambientPanel(int face, vec3 p) {
  return uAmbPanelOn > 0.5 && face == 2 && p.x > uAmbRect.x && p.x < uAmbRect.y && p.z > uAmbRect.z && p.z < uAmbRect.w ? uAmbL : vec3(0.0);
}
// 部屋の中の点 p（面の向き n）が受ける灯台の光。灯火の方へ窓を通って外へ出られれば届く（ガラスなら、その色を掛ける）
vec3 lighthouseIrr(vec3 p, vec3 n) {
  if (uLhOn <= 0.0) return vec3(0.0);
  vec3 v = p - uLhPos;
  float d2 = dot(v, v);
  vec3 w = v * inversesqrt(d2);
  float k = lhProfile(w);
  float c = -dot(n, w);
  if (k < 1e-4 || c <= 0.0 || !seesOutside(p, -w)) return vec3(0.0);
  return uLhI * (k * c / d2) * glassSunFactor(p, -w, false);
}
vec3 spotIrradiance(vec3 p, vec3 n) {
  vec3 e = ambientIrradiance(p, n) + lighthouseIrr(p, n);
  for (int i = 0; i < MAX_SPOTS; i++) {
    if (float(i) >= uSpotCount) break;
    e += spotOne(i, p, n);
  }
  return e;
}
// 水盤の底に届くスポットライト。水面で屈折して入る（向きの曲がりは省き、水に入る割合と、底までの水の吸収を掛ける）
vec3 spotBottom(vec3 b) {
  vec3 e = vec3(0.0);
  for (int i = 0; i < MAX_SPOTS; i++) {
    if (float(i) >= uSpotCount) break;
    vec3 l = normalize(uSpotPos[i] - b);
    e += spotOne(i, b, vec3(0.0, 1.0, 0.0)) * exp(-WATER_ABS * uPoolDepth / max(l.y, 0.2));
  }
  e += ambientIrradiance(b, vec3(0.0, 1.0, 0.0)) * exp(-WATER_ABS * uPoolDepth * 1.3); // 全体照明は斜めからも入るので、水の中の道のりを少し長めに見る
  return e * 0.97;
}
// 光線がライトの器具（小さな球）に当たれば、いちばん手前の器具の明るさ。
// 光を出すのは、向いている側（器具の口）だけで、後ろ側は暗い灰色の器具
vec3 spotLamp(vec3 o, vec3 d, float tMax) {
  vec3 col = vec3(0.0);
  if (uSpotLampOn < 0.5) return col;
  float best = tMax;
  for (int i = 0; i < MAX_SPOTS; i++) {
    if (float(i) >= uSpotCount) break;
    vec3 oc = o - uSpotPos[i];
    float b = dot(oc, d);
    float h = b * b - (dot(oc, oc) - uSpotR * uSpotR);
    if (h < 0.0) continue;
    float t = -b - sqrt(h);
    if (t < 0.0 || t > best) continue;
    best = t;
    vec3 nn = normalize(o + d * t - uSpotPos[i]);
    col = max(uSpotI[i] / (PI * uSpotR * uSpotR) * smoothstep(-0.2, 0.4, dot(nn, uSpotDir[i])), vec3(0.01));
  }
  return col;
}
`;

// 光の揺らぎの画像を読む（段階 1・2 で使う）。値は「直射日光の何倍の光が届いているか」
const causticRead = /* glsl */ `
uniform int uCausOn;
uniform sampler2D uCaus0;
uniform sampler2D uCaus1;
uniform sampler2D uCaus2;
uniform sampler2D uCaus4;
uniform sampler2D uCaus5;
uniform sampler2D uCausB;
// 太陽には大きさ（0.53°）があるので、水面から数 m 先に届く光の模様は数 cm ぼける。その程度に近くの 5 点を平均する
const float CAUS_TEXEL = ${(1 / CAUSTIC_SIZE).toFixed(6)};
float blurTap(sampler2D s, vec2 uv) {
  vec2 o = vec2(1.2 * CAUS_TEXEL);
  return (2.0 * texture(s, uv).r + texture(s, uv + o).r + texture(s, uv - o).r
    + texture(s, uv + vec2(o.x, -o.y)).r + texture(s, uv + vec2(-o.x, o.y)).r) / 6.0;
}
float causticAt(int face, vec3 p) {
  if (uCausOn == 0 || (face >= 8 && face < 1088) || face >= 1120) return 0.0;
  face = dirOf(face); // 曲面の部屋の壁・天井は、向きの面の画像に描く
  vec2 uv = faceUV(face, p);
  if (face == 0) return blurTap(uCaus0, uv);
  if (face == 1) return blurTap(uCaus1, uv);
  if (face == 2) return blurTap(uCaus2, uv);
  if (face == 4) return blurTap(uCaus4, uv);
  if (face == 5) return blurTap(uCaus5, uv);
  return 0.0;
}
// 水盤の底に屈折して届く日差し（底は水面から近いので、ぼけは小さい）
float causticBottom(vec3 p) {
  return uCausOn == 0 ? 0.0 : texture(uCausB, faceUV(3, p)).r;
}
`;

// ---- 段階 0：水面の光の揺らぎ（コースティクス）----
// 水面の網目の各点で、日差しを反射（屈折）させた先を求め、その面の画像の上に網目を描き直す。
// 網目が小さく縮んだ所ほど光が集まって明るい（明るさ = 元の網目の面積 / 届いた先の面積）。重なった所は足し合わせる
const causticVert = /* glsl */ `
${common}
uniform vec3 uGridO;
uniform vec3 uGridU;
uniform vec3 uGridV;
uniform float uWaterY;
uniform int uSource;   // 0 = 水盤、1 = 窓の外の水面
uniform int uMode;     // 0 = 反射、1 = 屈折
uniform int uTarget;   // 0〜5 = 部屋の面、6 = 水盤の底
out vec3 vOld;
out vec3 vNew;
out float vW;
void main() {
  vec3 p0 = uGridO + uv.x * uGridU + uv.y * uGridV;
  vec3 hw = uSource == 0 ? poolSurface(p0.xz) : seaWave(p0.xz);
  vec3 n = waveNormal(hw);
  vec3 p = vec3(p0.x, uWaterY + hw.x, p0.z);
  float ci = dot(n, uSunDir);
  float F = fresnelWater(ci);
  vec3 L = uMode == 1 ? refract(-uSunDir, n, 1.0 / IOR) : reflect(-uSunDir, n);
  // 水面が受ける日差しの量（傾きの余弦）× 反射または屈折する割合
  float w = max(ci, 0.0) * (uMode == 1 ? 1.0 - F : F) * cloudTrans(p);
  vec3 o;
  if (uSource == 0) {
    // 水盤：その点に日差しが窓から届いているか
    o = vec3(p.x, max(p.y, 0.0) + 1e-3, p.z);
    if (!seesOutside(o, uSunDir)) w = 0.0;
    if (uMode == 1) o = vec3(p.x, min(p.y, 0.0), p.z);
  } else {
    // 窓の外の水面：反射した光が窓の開口を通るか
    float wx = uWinFace == 0 ? uRoomMax.x : uRoomMin.x;
    float t = (wx - p.x) / (abs(L.x) < 1e-6 ? 1e-6 : L.x);
    vec3 q = p + L * t;
    if (!(t > 0.0 && q.z > uWinRect.x && q.z < uWinRect.y && q.y > uWinRect.z && q.y < uWinRect.w)) w = 0.0;
    o = q + L * 1e-3;
  }
  vec3 x;
  vec2 tuv;
  if (uTarget == 6) {
    float t = clamp((-uPoolDepth - o.y) / min(L.y, -1e-4), 0.0, 1e3);
    x = o + L * t;
    tuv = faceUV(3, x);
  } else {
    int f;
    float te = exitRoom(o, L, f);
    // 曲面の部屋の壁・天井（1088〜）は、向きの番号の面の画像に、当たった所を面に写して描く
    bool shell = f >= 1088 && dirOf(f) == uTarget;
    if (f != uTarget && !shell) w = 0.0;
    float t = shell ? te : clamp(planeT(uTarget, o, L), 0.0, 1e3);
    x = o + L * t;
    tuv = faceUV(uTarget, x);
  }
  vOld = p0;
  vNew = x;
  vW = w;
  gl_Position = vec4(tuv * 2.0 - 1.0, 0.0, 1.0);
}
`;
const causticFrag = /* glsl */ `
precision highp float;
in vec3 vOld;
in vec3 vNew;
in float vW;
out vec4 fragColor;
void main() {
  float oldA = length(cross(dFdx(vOld), dFdy(vOld)));
  float newA = length(cross(dFdx(vNew), dFdy(vNew)));
  fragColor = vec4(min(vW * oldA / max(newA, 1e-9), 60.0), 0.0, 0.0, 1.0);
}
`;

// ---- 段階 1：空の光と照り返しを、光の経路を追って求め、前のフレームまでの平均と重ねる ----
// 保存する値は「その点が受ける光（直射日光と、画面に出す段階で足す光の揺らぎを除く）/ π」。
// 反射率は画面に出す段階で掛ける（スクリーン面などの色の境目をならしてもぼけないように）
const traceFrag = /* glsl */ `
${common}
${causticRead}
uniform sampler2D uPrev;
uniform float uBlend;
uniform float uFrame;
uniform int uBounces;
uniform int uSpp;
in vec2 vUv;
out vec4 fragColor;

uint rngState;
uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float rnd() { rngState = pcg(rngState); return float(rngState) * (1.0 / 4294967296.0); }

// 余弦に比例した向き（拡散反射の跳ね返り）
vec3 cosineSample(vec3 n) {
  float u1 = rnd(), u2 = rnd();
  float r = sqrt(u1), phi = 2.0 * PI * u2;
  vec3 t, b; basis(n, t, b);
  return normalize(t * r * cos(phi) + b * r * sin(phi) + n * sqrt(max(0.0, 1.0 - u1)));
}

// 窓から見える空（と海）から受ける光（窓の面の 1 点を選ぶ。四角い部屋は凸なので、窓はどこからでも遮られずに見える。読み込んだ部屋の形では、間に物がないかを確かめる）
// 窓から入る空の光。2 通りの選び方を混ぜる（多重重点サンプリング、バランス・ヒューリスティック）
// - 窓の中の点を選ぶ（skyNee）：小さい窓に強い。ただし窓のすぐ近くの点では「面積 ÷ 距離²」が極端に大きくなり、
//   これだけだと白い点（ファイアフライ）が出る（天井いっぱいの天窓の、壁の上の縁など）
// - 照り返しの光線（余弦に比例した向き）がそのまま窓から外へ出たとき（skyBsdf）：大きい窓に強い
// どちらも「光 × cos ÷（2 つの確率密度の和）」で数えるので、1 回の値は「光 × π」を超えず、平均の明るさは変わらない。
// 照り返しの光線は、もともと追っているものを使う（足す光線は、最後の点の 1 本だけ。indirect）
// 窓が 2 つ（天窓＋左の窓）のときは、どちらの窓の点を選ぶかを半々で決める。部屋は凸なので、ある向きの光線が抜ける窓は 1 つだけで、
// その向きの確率密度は「その窓を選ぶ確率 × その窓の点を選んだときの密度」になる（k = 1 つ目 / 2 つ目の窓）
float windowSel() { return uWin2On > 0.5 ? 0.5 : 1.0; }
vec3 windowOutwardK(int k) { return k == 2 ? vec3(0.0, 1.0, 0.0) : windowOutward(); }
float windowPdf(int k, vec3 w, float d2) {
  if (k == 0) return 0.0;
  // 窓の点を一様に選んだときの、方向あたりの確率密度
  vec4 r = k == 2 ? uWin2Rect : uWinRect;
  float area = (r.y - r.x) * (r.w - r.z);
  return windowSel() * d2 / (max(dot(windowOutwardK(k), w), 1e-6) * area);
}
// 窓の中の点を選んで数える空の光（放射照度。π で割ると、拡散面が返す光になる）
vec3 skyNee(vec3 p, vec3 n) {
  // #shell
  // 曲面の部屋：開口が大きく、形も四角ではないので、窓の点は選ばない（照り返しの光線が開口から出たときだけ数える。windowIndex は 0）
  return vec3(0.0);
  // #end
  int k = uWin2On > 0.5 && rnd() < 0.5 ? 2 : 1;
  float r1 = rnd(), r2 = rnd();
  vec3 q = k == 2 ? vec3(mix(uWin2Rect.x, uWin2Rect.y, r1), uRoomMax.y, mix(uWin2Rect.z, uWin2Rect.w, r2)) : windowPoint(r1, r2);
  vec3 w = q - p;
  float d2 = dot(w, w);
  w *= inversesqrt(d2);
  float cp = dot(n, w), cq = dot(windowOutwardK(k), w);
  if (cp <= 0.0 || cq <= 0.0) return vec3(0.0);
  // 読み込んだ部屋の形は凸とは限らないので、窓の点までの間に物があれば届かない
  if (uPrimCount > 0.5) {
    int fo;
    float to = exitRoom(p, w, fo);
    if (to * to < d2 * 0.999 && !inWindow(fo, p + w * to)) return vec3(0.0);
  }
  return outsideRadianceAvg(w) * cp / (windowPdf(k, w, d2) + cp / PI);
}
// 照り返しの光線 d が窓 k から外へ出たとき（t = 窓までの距離）に数える空の光（拡散面が返す光、skyNee / π と同じ単位）
vec3 skyBsdf(vec3 n, vec3 d, float t, int k) {
  float pc = dot(n, d) / PI;
  return outsideRadianceAvg(d) * pc / (windowPdf(k, d, t * t) + pc);
}

vec3 sunIrradiance(vec3 p, vec3 n) {
  // I を真上の別の光にしたときの光（照り返しにも入れる。きらめきの網目は省く）。
  // H の網目に沿った幕は、照り返しでは網目を計算せず平均の明るさにする（跳ね返るたびに網目を計算すると重い。照り返しでは細かい形は見えない）
  vec3 cl = uCurtTop.w > 0.5 && curtAbove() ? curtainLightAvg(p, n) : curtainLightBase(p, n);
  if (uSunE.x + uSunE.y + uSunE.z <= 0.0) return cl;
  vec3 l = sunDirAt(vec2(rnd(), rnd()));
  float c = dot(n, l);
  return cl + (c > 0.0 && seesOutside(p, l) ? uSunE * glassSunFactor(p, l, false) * (c * cloudTrans(p)) : vec3(0.0));
}

vec3 indirect(vec3 p, vec3 n) {
  vec3 acc = skyNee(p, n) / PI;
  vec3 thr = vec3(1.0);
  // b 回目の光線で照り返しを 1 回たどる。照り返しの回数ぶんたどった後の 1 本は、空の光の 2 つ目の見本（skyBsdf）だけに使う
  for (int b = 0; b <= 6; b++) {
    vec3 d = cosineSample(n);
    int f;
    float t = exitRoom(p, d, f);
    vec3 q = p + d * t;
    if (inWindow(f, q)) { acc += thr * skyBsdf(n, d, t, windowIndex(f, q)); break; } // 窓から外へ出た：空の光の 2 つ目の見本
    if (b >= uBounces) break;
    acc += thr * screenLight(f, q, 5.0); // スクリーンに映した映像の光が、部屋をほんのり照らす（照り返しと同じくぼけた光）
    vec3 n2 = inwardNormal(f, q);
    vec3 a;
    vec3 e;
    q += n2 * EPS;
    if (uPoolOn == 1 && f == 3) {
      // 水盤の底：屈折して届いた日差し（光の揺らぎ）を、水に吸収されながら返す
      vec3 absorb = exp(-WATER_ABS * 2.0 * uPoolDepth);
      a = texAlbedo(3, q, vec3(${POOL_ALBEDO.toFixed(3)}), 20.0) * absorb;
      e = uSunE * causticBottom(q) + skyNee(q, n2) + spotIrradiance(q, n2) * 0.97;
    } else {
      a = albedoLod(f, q, 20.0); // 照り返しは、貼った画像の平均の色で返す
      e = sunIrradiance(q, n2) + uSunE * causticAt(f, q) + skyNee(q, n2) + spotIrradiance(q, n2);
    }
    acc += thr * a / PI * e;
    thr *= a; // 余弦に比例して向きを選ぶので、反射率を掛けるだけでよい
    p = q;
    n = n2;
  }
  return acc;
}

void main() {
  rngState = pcg(uint(gl_FragCoord.x) + pcg(uint(gl_FragCoord.y) + pcg(uint(uFrame))));
  vec3 sum = vec3(0.0);
  for (int s = 0; s < uSpp; s++) {
    int f; vec3 p, d;
    vec2 px = gl_FragCoord.xy - 0.5 + vec2(rnd(), rnd());
    if (!primaryHit(px, f, p, d) || inWindow(f, p)) continue; // 窓の外と部屋の外は画面に出す段階で描く
    vec3 n = inwardNormal(f, p);
    sum += indirect(p + n * EPS, n);
  }
  vec3 col = sum / float(uSpp) * uLightGain.x; // 照り返しの明るさ
  if (any(isnan(col)) || any(isinf(col))) col = vec3(0.0);
  vec3 prev = texture(uPrev, vUv).rgb;
  fragColor = vec4(mix(prev, col, uBlend), 1.0);
}
`;

// ---- 段階 2：画面に出す。照り返しの成分をならし、反射率・直射日光・光の揺らぎを加えて、露出 → トーンマッピング → sRGB ----
const displayFrag = /* glsl */ `
${common}
${causticRead}
uniform sampler2D uAccum;
uniform sampler2D uCurtTex;  // I：光のカーテンの筋（小さい画像で求めたもの。curtainFrag）
uniform vec4 uCurtJit;       // I：筋を求めるときの毎フレームのずらし（画素の中の x・y、視線の上の点の並び）と、前のフレームを残す割合
uniform sampler2D uCloudTex; // 窓越しに見える雲（半分の解像度で求めたもの。cloudFrag）
// 筋の画像を、まわりの画素と混ぜて読む（小さい画像の 1 画素の幅で 4 か所を読み、線形補間と合わせて約 3×3 画素をならす。
// 点の位置をずらしたざらつきが、引き伸ばすと点の模様に見えるため）
vec3 curtainBlur(vec2 uv) {
  vec2 t = 1.0 / vec2(textureSize(uCurtTex, 0));
  return 0.25 * (texture(uCurtTex, uv + t * vec2(-0.75, -0.75)).rgb + texture(uCurtTex, uv + t * vec2(0.75, -0.75)).rgb
    + texture(uCurtTex, uv + t * vec2(-0.75, 0.75)).rgb + texture(uCurtTex, uv + t * vec2(0.75, 0.75)).rgb);
}
uniform float uExposure;
uniform float uStride;      // ならす範囲（画素の間隔）。0 ならならさない
uniform float uSigmaP;      // ならす範囲（部屋の中の距離、m）
uniform float uSmoothR;     // ならす範囲の半径（画素の数。既定 3 = 7×7）
uniform float uSubN;        // 1 画素を何点に分けて計算するか（4 か 1）
uniform float uSunPts;      // 直射日光を確かめる太陽の円盤の点の数（既定 12）
uniform mat4 uViewProj;
in vec2 vUv;
out vec4 fragColor;
// 雲を半分の解像度で求めたときは、向き d の雲をその画像から読んで、この画素の雲にする（画面の外の向きは、これまでどおりその場で求める）
void cloudFromHalf(vec3 d) {
  if (uCloudPerf.x < 0.5 || gCloudDone || uCloudOn == 0 || uCloudMode < 0.5 || d.y <= 0.0) return;
  vec4 c = uViewProj * vec4(d, 0.0); // 無限に遠い所が画面のどこに映るか
  if (c.w <= 0.0) return;
  vec2 uv = c.xy / c.w * 0.5 + 0.5;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return;
  gCloudVal = texture(uCloudTex, uv);
  gCloudDone = true;
}

// ---- 水盤の魚・植物（段階 2 の前に描いた画像を読む。src/room/gpu.ts と同じ）----
// uObjTex：物の直接の光（rgb）と、カメラからの道のり（a。水の中なら正、水の上なら負）。uObjAlb：物の色（rgb）と、物があるか（a）
uniform sampler2D uObjTex;
uniform sampler2D uObjAlb;
uniform sampler2D uObjShadow;
void objLoad(vec2 q, out vec4 light, out vec4 alb) {
  ivec2 t = clamp(ivec2(floor(q)), ivec2(0), textureSize(uObjTex, 0) - 1);
  light = texelFetch(uObjTex, t, 0);
  alb = texelFetch(uObjAlb, t, 0);
}
// 水面の点 p から屈折して水の中へ進む光線（rd）の先の物（魚・植物）：vec4(物の明るさ, 水の中の道のり)。なければ道のり 1e9。
// 物の画像は平らな水面で屈折した見え方で描いてあるので、波で曲がった分（平らな水面との向きの差 × 物までの道のり）だけずらして読む
vec4 objUnder(vec3 p, vec3 d, vec3 rd, vec3 ind) {
  vec4 none = vec4(0.0, 0.0, 0.0, 1e9);
  if (uObjOn < 0.5) return none;
  vec3 rf = refract(d, vec3(0.0, 1.0, 0.0), 1.0 / IOR);
  float lw = uObjDepth / max(-rd.y, 0.2);
  vec4 c = uViewProj * vec4(p + (rd - rf) * lw, 1.0);
  if (c.w <= 0.0) return none;
  vec4 fl, fa;
  objLoad((c.xy / c.w * 0.5 + 0.5) * uRes, fl, fa);
  if (fa.a < 0.5 || fl.w <= 0.0) return none;
  // 物に届くまわりの光は、水面で受ける照り返しの光を、物の深さ（水の中の道のり × 下向きの割合）までの吸収で弱めたもの
  float w = max(fl.w - distance(uCamPos, p), 0.0);
  return vec4(fl.rgb + fa.rgb * ind * exp(-WATER_ABS * w * max(-rd.y, 0.1)), w);
}
// 水盤の底の点 b で、魚・植物の影が日差しをさえぎらない割合（影の画像の画素の段が見えないよう、近くの 5 点でぼかす）
float objShade(vec3 b) {
  if (uObjOn < 0.5) return 1.0;
  vec4 a = uFishArea;
  vec2 uv = vec2((b.x - a.x) / (a.y - a.x), (b.z - a.z) / (a.w - a.z));
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return 1.0;
  float o = 1.5 / float(textureSize(uObjShadow, 0).x);
  float sh = (2.0 * texture(uObjShadow, uv).r + texture(uObjShadow, uv + vec2(o, o)).r + texture(uObjShadow, uv - vec2(o, o)).r
    + texture(uObjShadow, uv + vec2(o, -o)).r + texture(uObjShadow, uv + vec2(-o, o)).r) / 6.0;
  return 1.0 - 0.85 * sh;
}

// 太陽の円盤の決まった 12 点から、窓を通って届く直射日光（影の縁のぼけは円盤の大きさで決まる）
// ---- プリズム（画面に出す段階で足す光。照り返しの計算には入れない）----
// 虹の色（t = 0 で赤 → 1 で紫）。少し白を混ぜて淡くする
vec3 spectrum(float t) {
  vec3 c = clamp(abs(fract(t * 0.8 + vec3(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0);
  return mix(c, vec3(0.6), 0.3);
}
// プリズムで日差しが変わる分（放射照度の差）。
// 虹：プリズム i に日が当たっていれば、日差しの進む向き d を、稜 A のまわりに「曲がる角度」〜「＋赤と紫の差」だけ曲げた扇の中に光が出る。
//   点 p がその扇の中にあれば、扇の中の角度で色が決まる。扇の幅はプリズムの大きさ。扇が広がる分だけ淡くなる（遠いほど淡い）
// 影：本来まっすぐ進むはずだった日差しの、プリズムの後ろの所は暗くなる
vec3 hungLight(vec3 p, vec3 n) {
  if (uSunE.x + uSunE.y + uSunE.z <= 0.0) return vec3(0.0);
  vec3 d = -uSunDir; // 日差しの進む向き
  float cl = dot(n, uSunDir);
  bool lit = cl > 0.0 && seesOutside(p, uSunDir);
  float half_ = 0.5 * uPrismSize;
  vec3 sum = vec3(0.0);
  float shade = 0.0, cover = 0.0;
  vec3 hue = vec3(0.0); // 虹の色（扇の広がりで淡くしない）。日なたで、減らした白の代わりに足す
  for (int i = 0; i < MAX_PRISMS; i++) {
    if (float(i) >= uPrismCount) break;
    vec3 P = uPrismPos[i];
    if (!seesOutside(P, uSunDir)) continue; // プリズムに日が当たっていない
    float sunP = cloudTrans(P);
    vec3 v = p - P;
    // 影：まっすぐ進む日差しの線からの距離
    float s = dot(v, d);
    if (lit && s > 0.0) { float r = length(v - d * s) / half_; shade += exp(-r * r) * sunP; }
    // 虹
    float D = length(v);
    if (D < 0.05) continue;
    vec3 u = v / D;
    float c = dot(n, -u);
    if (c <= 0.0) continue;
    vec3 A0 = normalize(uPrismAxis[i] - d * dot(uPrismAxis[i], d));
    vec3 B0 = cross(d, A0);
    float b = half_ / D;                                       // プリズムの大きさによるぼけ（角度）
    float spread = uPrismSize / (uPrismDisp * D + uPrismSize); // 扇が広がって淡くなる割合
    // 面ごとに、稜を日差しのまわりに等しく回した向きで、虹の扇を出す（曲がる角度も面ごとに少し違う）
    for (int f = 0; f < 4; f++) {
      if (float(f) >= uPrismFacets) break;
      float th = 6.2832 * float(f) / uPrismFacets;
      vec3 A = A0 * cos(th) + B0 * sin(th);
      vec3 e = cross(A, d);
      float phi = atan(dot(u, e), dot(u, d)) - uPrismDev * (0.75 + 0.25 * float(f)); // 扇の始まり（赤）からの角度
      float inFan = smoothstep(-b, b, phi) * (1.0 - smoothstep(-b, b, phi - uPrismDisp));
      float w = dot(u, A) * D / half_;                     // 扇に垂直な向きのずれ（プリズムの大きさで割る）
      float m = inFan * exp(-w * w);
      if (m <= 1e-4) continue;
      vec3 col = spectrum(clamp(phi / uPrismDisp, 0.0, 1.0));
      sum += col * (2.0 * m * spread * c * sunP / uPrismFacets);
      hue += col * (m * sunP);
      cover += m * sunP;
    }
  }
  sum *= uPrismStrength;
  // 日なたに落ちた虹：そのままでは明るい日だまりに埋もれて色が見えないので、虹の範囲では白い日差しを uPrismVivid の割合だけ
  // 虹の色に置き換える（明るさはほぼそのまま）。プリズムの影（まっすぐ進むはずだった日差し）は 35% 暗くする
  if (!lit) return uSunE * sum;
  float sunHere = cl * cloudTrans(p);
  float k = uPrismVivid * min(cover, 1.0);
  vec3 swap = hue / max(cover, 1e-4) * 1.6; // 虹の色（平均の明るさをおよそ白に合わせる）
  return uSunE * (sum + sunHere * (k * (swap - vec3(1.0)) - vec3(min(shade, 1.0) * 0.35)));
}
// 水の光の揺らぎ。プリズムのときは、赤・緑・青を日差しの向きに少しずつずらして、縁を虹色ににじませる
// ---- A：日だまりの中の虹色の筋（演出寄り）----
vec2 prismHash(vec2 c) {
  vec3 q = fract(c.xyx * vec3(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.xx + q.yz) * q.zy);
}
// 日差しに垂直な面の上の模様（q は日差しに垂直な面での座標 m）。格子の各升に、確率 uStreakAmount で 1 本の虹色の筋を置く。
// 模様は日差しの向きにはどこまでも同じなので、斜めに当たる面では日差しの向きに長く伸びた筋になる。rgb = 色 × 濃さ、a = 濃さ
vec4 streakPattern(vec2 q) {
  float s = uStreakLen, cell = s * 1.3;
  vec2 gi = floor(q / cell);
  vec4 sum = vec4(0.0);
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 c = gi + vec2(float(i), float(j));
      vec2 h = prismHash(c), h2 = prismHash(c + 17.0);
      if (h2.x > uStreakAmount) continue;
      vec2 ctr = (c + 0.2 + 0.6 * h) * cell;
      float ang = uStreakAngle + (h2.y - 0.5) * 0.6 + 0.25 * sin(uPrismPhase + 6.2832 * h.x);
      vec2 e = vec2(cos(ang), sin(ang));
      vec2 d = q - ctr;
      float a = dot(d, e) / s + 0.5;                   // 筋の端から端へ 0〜1（虹の色の並び）
      float w = dot(d, vec2(-e.y, e.x)) / (s * 0.25); // 筋の幅の向き
      float m = smoothstep(0.0, 0.2, a) * (1.0 - smoothstep(0.8, 1.0, a)) * exp(-w * w * 3.0);
      sum += vec4(spectrum(clamp(a, 0.0, 1.0)), 1.0) * m;
    }
  }
  return sum;
}
// 筋の所では、白い日差しを虹色の光に置き換える（日が差している所だけ）
vec3 streakLight(vec3 p, vec3 n) {
  if (uSunE.x + uSunE.y + uSunE.z <= 0.0) return vec3(0.0);
  float c = dot(n, uSunDir);
  if (c <= 0.0 || !seesOutside(p, uSunDir)) return vec3(0.0);
  vec3 t, b; basis(uSunDir, t, b);
  vec4 pat = streakPattern(vec2(dot(p, t), dot(p, b)));
  vec3 delta = pat.rgb * (2.0 * uPrismStrength) - vec3(min(pat.a, 1.0) * min(uPrismStrength, 1.0));
  return uSunE * (c * cloudTrans(p)) * delta;
}

// ---- C：窓をプリズムの板で覆う ----
// 窓から入る日差しは、すべて板で曲がる。色 t（赤 0 → 紫 1）ごとに、太陽の向きを板の稜のまわりに「曲がる角度 ＋ 虹の広がり × t」だけ回し、
// 点 p からその向きに窓（同じ窓）が見えれば、その色の日差しが届く。日だまりは色ごとに少しずつずれて重なり、重なった所は白く、縁は虹色になる
const int PANEL_SAMPLES = 16;
vec3 spectrumPure(float t) {
  return clamp(abs(fract(t * 0.8 + vec3(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0);
}
vec3 panelLight(vec3 p, vec3 n) {
  if (uSunE.x + uSunE.y + uSunE.z <= 0.0) return vec3(0.0);
  vec3 sum = vec3(0.0), wsum = vec3(0.0);
  for (int j = 0; j < PANEL_SAMPLES; j++) wsum += spectrumPure((float(j) + 0.5) / float(PANEL_SAMPLES));
  for (int k = 1; k <= 2; k++) {
    if (k == 2 && uWin2On < 0.5) break;
    if (dot(uSunDir, k == 2 ? vec3(0.0, 1.0, 0.0) : windowOutward()) <= 0.0) continue; // 太陽が、この窓の外側にない
    int face = k == 2 ? 2 : uWinFace;
    vec3 A = face == 2 ? vec3(cos(uPanelRidge), 0.0, sin(uPanelRidge)) : vec3(0.0, sin(uPanelRidge), cos(uPanelRidge));
    vec3 axs = cross(A, uSunDir);
    float ad = dot(A, uSunDir);
    for (int j = 0; j < PANEL_SAMPLES; j++) {
      float t = (float(j) + 0.5) / float(PANEL_SAMPLES);
      float ang = uPrismDev + uPrismDisp * t;
      vec3 L = uSunDir * cos(ang) + axs * sin(ang) + A * ad * (1.0 - cos(ang)); // 板を通った後に、この色の光がやって来る向き
      float c = dot(n, L);
      if (c <= 0.0) continue;
      int f;
      float tt = exitRoom(p, L, f);
      vec3 q = p + L * tt;
      if (k == 2 ? inWindow2(f, q) : inWindow1(f, q)) sum += spectrumPure(t) * c;
    }
  }
  return uSunE * (cloudTrans(p) * uPrismStrength) * sum / wsum;
}

// ---- D：日差しの先の虹の筋（窓ガラスに付けた小さなプリズムから出る、細い光の束）----
// 束 i は、ガラスの所 P で日を受け、日差しの向き d を稜 A のまわりに「曲がる角度 ＋ 虹の広がり × t」だけ曲げた向き L に進む（色 t ごとに少しずつ違う向き）。
// 点 p が L の線から近ければ（太さは進んだ距離で太くなる）、その色の光が届く。線からの距離で測るので、斜めに当たる面では日差しの向きに長く伸びた筋になり、
// 色は筋の幅の向きに並ぶ。束が太くなる分だけ淡くなる。日なたでは、B と同じく白い日差しを虹の色に置き換えて色を見せる
const int BEAM_SAMPLES = 7;
vec3 beamLight(vec3 p, vec3 n) {
  if (uSunE.x + uSunE.y + uSunE.z <= 0.0) return vec3(0.0);
  vec3 d = -uSunDir;
  float cl = dot(n, uSunDir);
  bool lit = cl > 0.0 && seesOutside(p, uSunDir);
  float r0 = 0.5 * uPrismSize;
  vec3 wsum = vec3(0.0);
  for (int j = 0; j < BEAM_SAMPLES; j++) wsum += spectrumPure((float(j) + 0.5) / float(BEAM_SAMPLES));
  vec3 sum = vec3(0.0), hue = vec3(0.0);
  float cover = 0.0;
  for (int i = 0; i < MAX_PRISMS; i++) {
    if (float(i) >= uPrismCount) break;
    vec3 P = uPrismPos[i];
    if (!seesOutside(P, uSunDir)) continue; // ガラスのプリズムに日が当たっていない
    vec3 A = uPrismAxis[i] - d * dot(uPrismAxis[i], d);
    if (dot(A, A) < 1e-6) continue;
    A = normalize(A);
    vec3 e = cross(A, d);
    vec3 v = p - P;
    float sunP = cloudTrans(P);
    float mMax = 0.0;
    for (int j = 0; j < BEAM_SAMPLES; j++) {
      float t = (float(j) + 0.5) / float(BEAM_SAMPLES);
      float ang = uPrismDev + uPrismDisp * t;
      vec3 L = d * cos(ang) + e * sin(ang); // この色の光が進む向き
      float s = dot(v, L);
      if (s <= 0.0) continue;
      float c = dot(n, -L);
      if (c <= 0.0) continue;
      float R = r0 + uBeamBlur * s;
      vec3 w = v - L * s;
      float m = exp(-2.0 * dot(w, w) / (R * R));
      if (m <= 1e-4) continue;
      vec3 col = spectrumPure(t);
      sum += col * (m * (r0 * r0) / (R * R) * c * sunP);
      hue += col * (m * sunP);
      mMax = max(mMax, m);
    }
    cover += mMax * sunP;
  }
  sum *= uPrismStrength / max(dot(wsum, vec3(1.0 / 3.0)), 1e-4); // 色を足し合わせると白（明るさ 1）になるように
  if (!lit) return uSunE * sum;
  float sunHere = cl * cloudTrans(p);
  float k = uPrismVivid * min(cover, 1.0);
  vec3 swap = hue / max(dot(hue, vec3(1.0 / 3.0)), 1e-4); // 虹の色（平均の明るさを白に合わせる）
  return uSunE * (sum + sunHere * k * (swap - vec3(1.0)));
}

// プリズムで日差しが変わる分（A・B・D。C は日差しそのものを置き換えるので sunLight で扱う）
vec3 patternLight(vec3 p, vec3 n) {
  if (uPrismOn < 0.5) return vec3(0.0);
  if (uPrismPattern < 0.5) return streakLight(p, n);
  if (uPrismPattern < 1.5) return hungLight(p, n);
  if (uPrismPattern > 2.5 && uPrismPattern < 3.5) return beamLight(p, n);
  return vec3(0.0);
}

// ---- E・F・G 共通：有機的な縁 ----
// 内側の淡い色（明るさはそのまま、amt で濃さ）
vec3 pastelTint(vec2 q, float t, float amt) {
  vec3 h = spectrumPure(fract(0.5 + 0.6 * orgNoise(q, t)));
  return vec3(1.0) + amt * 0.6 * (h / max(dot(h, vec3(1.0 / 3.0)), 1e-3) - vec3(1.0));
}
// 縁の光の割合（色ごと）。sd は縁からの符号つきの距離（中は負）。e = (色の帯の幅, ぼかしの幅, 外へ広がる光の明るさ, 外へ広がる幅)、
// lk = (色の濃さ, 外へ広がる光の色合い)。中は 1（白）。縁は、色 t ごとに縁の位置を 帯の幅 × (t − 0.5) だけずらして重ねるので虹色の帯になる。
// 外へは、縁の光が届かない分だけ淡い色の光を足し、外へ広がる幅で消えていく
vec3 organicEdge(float sd, vec4 e, vec2 lk) {
  vec3 sum = vec3(0.0), wsum = vec3(0.0);
  for (int j = 0; j < 7; j++) {
    float t = (float(j) + 0.5) / 7.0;
    vec3 c = spectrumPure(t);
    wsum += c;
    sum += c * (1.0 - smoothstep(-e.y, e.y, sd + (t - 0.5) * e.x));
  }
  vec3 col = sum / wsum;
  float l = dot(col, vec3(1.0 / 3.0));
  col = max(vec3(l) + (col - vec3(l)) * lk.x, vec3(0.0));
  float h = 1.0 - min(max(sd, 0.0) / e.w, 1.0);
  return col + (e.z * h * h * (1.0 - min(l, 1.0))) * (vec3(0.3) + 0.7 * spectrumPure(lk.y));
}

// E・F：点 p から日差しの向きに窓の面まで進んだ所の、窓の縁までの符号つきの距離（窓の面の上で測る m、中は負）。q はその窓の面の上の位置。
// 太陽が窓の外側になければ大きな値。天窓＋左の窓で 2 つが角でつながっているときは、つながっている辺は縁にしない（天井と壁の境目に色の帯が出ないように）
float windowSd(vec3 p, out vec2 q) {
  float best = 1e3;
  q = vec2(0.0);
  for (int k = 1; k <= 2; k++) {
    if (k == 2 && uWin2On < 0.5) break;
    if (dot(uSunDir, k == 2 ? vec3(0.0, 1.0, 0.0) : windowOutward()) <= 0.0) continue;
    int face = k == 2 ? 2 : uWinFace;
    float t = planeT(face, p, uSunDir);
    if (t <= 0.0) continue;
    vec3 h = p + uSunDir * t;
    vec2 uv = face == 2 ? h.xz : h.zy;
    vec4 r = k == 2 ? uWin2Rect : uWinRect;
    if (uWin2On > 0.5 && uWin2Rect.x <= uRoomMin.x + 1e-3 && uWinRect.w >= uRoomMax.y - 1e-3) {
      if (k == 1) r.w = 1e3; else r.x = -1e3;
    }
    vec2 dd = abs(uv - 0.5 * vec2(r.x + r.y, r.z + r.w)) - 0.5 * vec2(r.y - r.x, r.w - r.z);
    float sd = length(max(dd, 0.0)) + min(max(dd.x, dd.y), 0.0);
    if (sd < best) { best = sd; q = uv; }
  }
  return best;
}
// F：有機的な日だまりの縁。窓の面の上で縁を揺らぎでずらし、縁を虹色の帯にする（ふつうの直射日光の代わり）
vec3 organicSun(vec3 p, vec3 n) {
  float cl = dot(n, uSunDir);
  if (cl <= 0.0 || uSunE.x + uSunE.y + uSunE.z <= 0.0) return vec3(0.0);
  vec2 q;
  float sd = windowSd(p, q);
  if (sd > 1e2) return vec3(0.0);
  vec2 qs = q / uOrgShape.y;
  vec3 m = organicEdge(sd + uOrgShape.x * orgNoise(qs, uOrgShape.z), uOrgEdge, uOrgLook);
  m *= pastelTint(qs * 0.3 + 3.1, uOrgShape.z * 0.5, uOrgShape.w);
  return uSunE * (cl * cloudTrans(p)) * m;
}

// H：水のきらめき。窓の面の上の位置で、ゆっくり動く点で区切った網目を作り、網目の線を明るくする（水底に映る光のように）。
// 赤・緑・青で網目を少しずつずらして読むので線の縁が虹色になり、線のまわりには薄い膜のような虹色をにじませる。日差しに掛ける倍率（色ごと）を返す
// 線の明るさ（芯と、まわりの淡い光）
float shimLine(float e, float w) {
  return exp(-e * e / (w * w)) + 0.25 * exp(-e / (3.0 * w));
}
// 色の並び（0〜1）の位置 s の色。選んだ色があればその間をつなぎ、なければ虹の色の範囲から取る
vec3 shimColorAt(float s) {
  if (uShimPalN < 1.5) return spectrumPure(mix(uShimColor.y, uShimColor.z, s));
  float k = clamp(s, 0.0, 1.0) * (uShimPalN - 1.0);
  int i = int(min(floor(k), uShimPalN - 2.0));
  return mix(uShimPal[i], uShimPal[i + 1], k - float(i));
}
// 色の濃さ（明るさはそのまま）
vec3 shimSat(vec3 c) {
  float l = dot(c, vec3(1.0 / 3.0));
  return max(vec3(l) + (c - vec3(l)) * uShimColor.w, vec3(0.0));
}
// 網目を置く位置。面に置くときは、面の向きに合わせた 2 つの軸（床・天井は左右と奥行き、左右の壁は奥行きと高さ、奥と手前の壁は左右と高さ）
vec3 shimmer(vec3 p, vec3 n) {
  if (uShimOn == 0.0) return vec3(1.0);
  vec2 q;
  // I と融合するときは、カーテンと同じ空の面に網目を置く（カーテンと一緒に流れ、日差しの向きに写る）
  if (uCurtFuse > 0.5 && (uSunDir.y > 0.02 || curtAbove())) q = curtainPlane(p);
  else if (uShimSurface > 0.5) q = abs(n.y) > 0.5 ? p.xz : (abs(n.x) > 0.5 ? p.zy : p.xy);
  else if (windowSd(p, q) > 1e2) return vec3(1.0);
  float t = uShimShape.w, w = uShimShape.y;
  vec3 base = shimBase(q);
  vec2 x = base.xy;
  float e = base.z;
  vec2 dd = uShimLook.z * vec2(0.6, 0.8);
  // 線の縁：色の数だけ網目をずらして読み、色ごとの線を重ねる（ぴったり重なった所は色の平均、ずれた所は色が分かれる）
  float nc = uShimColor.x;
  vec3 sum = vec3(0.0);
  float wsum = 0.0;
  for (int j = 0; j < MAX_SHIM_COLORS; j++) {
    if (float(j) >= nc) break;
    float s = float(j) / (nc - 1.0);
    vec3 c = shimColorAt(s);
    float cell = e;
    if (uShimLook.z != 0.0 && 2.0 * s - 1.0 != 0.0) cell = shimCell(x + (2.0 * s - 1.0) * dd, t);
    sum += c * shimLine(cell, w);
    wsum += dot(c, vec3(0.2126, 0.7152, 0.0722));
  }
  vec3 l = shimSat(sum / max(wsum, 1e-3));
  // 膜の色：色の並びを行って戻る（端の色から反対の端の色へ飛ばない）
  vec3 film = vec3(1.0);
  if (uShimLook.w != 0.0) {
    film = shimSat(shimColorAt(abs(2.0 * fract(0.5 * orgNoise(x * 0.4 + 2.7, 0.6 * t) + 2.0 * e) - 1.0)));
    film /= max(dot(film, vec3(1.0 / 3.0)), 1e-3);
  }
  vec3 m = (uShimLook.x * uShimBaseCol + uShimLook.y * l * uShimLineCol) * mix(vec3(1.0), film, uShimLook.w * exp(-e / (4.0 * w)));
  return mix(vec3(1.0), m, uShimOn);
}

// I を真上の別の光にしたとき、画面に見える面が受ける光。H と融合するときは、落ちた所にきらめきの網目を掛ける
vec3 curtainLight(vec3 p, vec3 n) {
  vec3 k = curtainLightBase(p, n);
  return uCurtFuse > 0.5 && k.x + k.y + k.z > 0.0 ? k * shimmer(p, n) : k;
}

// ---- I：日差しと交わる所を強める（uCross。真上の光のとき）----
// 交わる所で色を鮮やかにし、小さな光の点を瞬かせる（演出。空気中のちりや水しぶきが光るように見せる）
vec3 crossHash3(vec3 c) { return fract(sin(vec3(dot(c, vec3(127.1, 311.7, 74.7)), dot(c, vec3(269.5, 183.3, 246.1)), dot(c, vec3(113.5, 271.9, 124.6)))) * 43758.5453); }
// 色相 h（0〜1）の鮮やかな色
vec3 crossHue(float h) { return clamp(abs(fract(h + vec3(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0); }
// 鮮やかさを k 倍にする（明るさ（輝度）は変えない）
vec3 crossSat(vec3 c, float k) { float l = dot(c, vec3(0.2126, 0.7152, 0.0722)); return max(vec3(0.0), l + (c - l) * k); }
// 色のついた光の色の濃さ（uLightGain.w。src/room/gpu.ts と同じ）
vec3 lightSat(vec3 c) {
  float k = uLightGain.w;
  if (abs(k - 1.0) < 1e-3) return c;
  vec3 s = uSunE.x + uSunE.y + uSunE.z > 0.0 ? max(uSunE / max(dot(uSunE, vec3(0.2126, 0.7152, 0.0722)), 1e-6), vec3(1e-3)) : vec3(1.0);
  return s * crossSat(c / s, k);
}
// 点ごとの瞬き（0〜1）：点ごとにちがう速さ・ずれで、ときどき鋭く明るくなる
float crossTwinkle(vec3 h) { return pow(0.5 + 0.5 * sin(uCross.w * (1.5 + 2.5 * h.y) + 6.2832 * h.z), 16.0); }
// 点の色：白に、点ごとの色相を半分混ぜる（虹色にきらめく）
vec3 crossSparkColor(vec3 h) { return mix(vec3(1.0), crossHue(fract(h.y * 7.3 + h.x)), 0.5); }
// 面の点 p が受ける日差し sun とカーテンの光 cur を足す。重なる所では色を鮮やかにし、瞬く点を足す
vec3 crossSurface(vec3 p, vec3 sun, vec3 cur) {
  vec3 s = sun + cur;
  if (uCross.x < 0.5) return s;
  // 重なりの強さ：日差しとカーテンの光の、それぞれの最大に対する割合の小さい方
  float ss = dot(sun, vec3(1.0)) / max(dot(uSunE, vec3(1.0)), 1e-4);
  float cc = dot(cur, vec3(1.0)) / max(dot(uCurtE, vec3(1.0)), 1e-4);
  float ov = clamp(2.0 * min(ss, cc), 0.0, 1.0);
  if (ov <= 0.0) return s;
  s = crossSat(s, 1.0 + 2.5 * uCross.y * ov);
  // 瞬く点：3 cm の升目に 1 つ置き、量に応じて一部の升目だけ使う。大きさは画面の約 1.5 画素
  vec3 c = floor(p / 0.03), h = crossHash3(c);
  if (h.x < 0.35 * uCross.z) {
    vec3 q = (c + 0.2 + 0.6 * crossHash3(c + 17.0)) * 0.03;
    float r = clamp(1.5 * distance(uCamPos, p) * uPixAngle, 0.002, 0.012);
    float b = (1.0 - smoothstep(0.0, r, distance(p, q))) * crossTwinkle(h) * ov;
    s += (uSunE + uCurtE) * (6.0 * b) * crossSparkColor(h);
  }
  return s;
}

// I：カメラから距離 tmax までの視線（部屋の中の部分）で、空気が散らして目に届く日差し（光のカーテンの筋）。
// 視線の上の 16 点で、日差しが届くか（窓・ガラスから外が見えるか × カーテンの模様）を調べて足す。点の位置は画素ごとにずらす（縞を出さない）
vec3 curtainAir(vec3 o, vec3 d, float tmax, vec2 px) {
  if (uCurtOn < 0.5 || uCurtLook.x <= 0.0 || (!curtAbove() && uSunDir.y <= 0.02)) return vec3(0.0);
  bool above = curtAbove();
  vec3 L = curtL();
  vec3 dd = safeDir(d);
  // 真上の光で上端を天井より高くしたときは、天井の上まで筋を伸ばす（天井に当たる視線も、その先の上端まで数える。天から降りてくるように見せる演出）
  float top = above ? max(uRoomMax.y, curtTop()) : uRoomMax.y;
  if (above && top > uRoomMax.y + 0.01 && d.y > 0.0 && o.y + d.y * tmax > uRoomMin.y + 0.85 * (uRoomMax.y - uRoomMin.y)) tmax = 1e3;
  vec3 a = (uRoomMin - o) / dd, b = (vec3(uRoomMax.x, top, uRoomMax.z) - o) / dd;
  float t0 = max(max(max(min(a.x, b.x), min(a.y, b.y)), min(a.z, b.z)), 0.0);
  float t1 = min(min(min(max(a.x, b.x), max(a.y, b.y)), max(a.z, b.z)), tmax);
  if (t1 <= t0) return vec3(0.0);
  int ns = 16;
  float dt = (t1 - t0) / float(ns);
  // H の網目に沿った幕は細いので、調べる点の間隔（水平の向き、網目の 1 つ分 = 1）だけ幕をぼかす
  gCurtBlur = above && uCurtTop.w > 0.5 ? dt * length(d.xz) / uShimShape.x : 0.0;
  // 上端を天井より高くしたときは、上端の近くで筋を薄くしていく（光が空から現れるように）
  float fadeLen = top > uRoomMax.y + 0.01 ? max(0.3 * (top - uRoomMin.y), 0.5) : 0.0;
  // 点の並びは画素ごとにずらし、さらに毎フレームずらす（前のフレームと混ぜて平均すると、視線に沿ってなめらかになる）
  float j = fract(52.9829189 * fract(dot(px, vec2(0.06711056, 0.00583715))) + uCurtJit.z);
  float sum = 0.0;
  vec3 col = vec3(0.0);
  // 日差しと交わる所（真上の光のとき）：筋の点のうち日差しも届く所の割合と、瞬く点の光
  bool xOn = above && uCross.x > 0.5 && uSunDir.y > 0.0 && uSunE.x + uSunE.y + uSunE.z > 0.0;
  float tot = 0.0, xs = 0.0;
  vec3 spark = vec3(0.0);
  for (int i = 0; i < 32; i++) {
    if (i >= ns) break;
    float ti = t0 + (float(i) + j) * dt;
    vec3 x = o + d * ti;
    float m = curtainMask(x) * (above ? 1.0 : cloudOnly(x));
    if (fadeLen > 0.0) m *= smoothstep(top, top - fadeLen, x.y);
    if (m > 0.002 && (above ? curtReach(x) : seesOutside(x, uSunDir))) {
      // H と融合するときは、筋の中にも網目の明暗と虹色を通す（床のきらめきの線とつながる光の筋）
      if (uCurtFuse > 0.5) col += m * shimmer(x, vec3(0.0, 1.0, 0.0));
      else sum += m;
      tot += m;
      if (xOn && seesOutside(x, uSunDir)) {
        float sh = m * cloudOnly(x);
        xs += sh;
        // 瞬く点：40 cm の升目に 1 つ置く（量に応じて一部）。視線がその点の近く（小さい画像の約 1 画素）を通り、この区間にあれば光る
        vec3 c = floor(x / 0.4), h = crossHash3(c);
        if (h.x < 0.5 * uCross.z) {
          vec3 q = (c + 0.1 + 0.8 * crossHash3(c + 31.0)) * 0.4;
          float tq = dot(q - o, d);
          float r = max(0.01, tq * uPixAngle * uCurtDiv);
          float dq = length(q - o - d * tq);
          if (abs(tq - ti) < 0.5 * dt) spark += sh * (1.0 - smoothstep(0.0, r, dq)) * crossTwinkle(h) * crossSparkColor(h);
        }
      }
    }
  }
  gCurtBlur = 0.0;
  // 散らし方（ヘニエイ・グリーンスタイン）：g が大きいほど、太陽の側を見たときに明るい
  float g = uCurtLook.y, c = dot(d, L);
  float phase = (1.0 - g * g) / (4.0 * PI * pow(max(1.0 + g * g - 2.0 * g * c, 1e-4), 1.5));
  // 明るさ：日差しが通る道のり 1m あたり、濃さ 1 で日差しの 0.1 倍（どの向きにも同じに散らすときの明るさを 1 とした倍率を掛ける）。
  // 本物の空気より濃い（演出として筋が見えるように）
  vec3 air = (above ? uCurtE : uSunE) * (0.1 * uCurtLook.x * 4.0 * PI * phase * dt) * (col + vec3(sum));
  if (!xOn || xs <= 0.0) return air;
  // 日差しの中を通る割合だけ、筋の色を鮮やかにし、瞬く点を足す（点の明るさは道のりによらない）
  float ov = clamp(2.0 * xs / max(tot, 1e-4), 0.0, 1.0);
  return crossSat(air, 1.0 + 2.5 * uCross.y * ov) + (uSunE + uCurtE) * (0.6 * uCross.z) * spark;
}

// G：虹のしみ。窓辺の見えない物 i（位置 P）を通った日差しが、日差しの向き d から稜 A のまわりに曲がって進み（向き L）、当たった面にしみを作る。
// 点 p を L に垂直な面で測った位置を、進んだ距離で広がる半径 R で割り、その向きごとに揺らぐ半径（丸みのある不定形）と比べて縁からの距離にする。
// 光は広がる分だけ淡くなる。斜めに当たる面では、日差しの向きに伸びた形になる
vec3 blobLight(vec3 p, vec3 n) {
  if (uBlobCount < 0.5 || uSunE.x + uSunE.y + uSunE.z <= 0.0) return vec3(0.0);
  vec3 d = -uSunDir;
  float r0 = uBlobBeam.x;
  float reach = 1.0 + uBlobShape.x + 0.5 * abs(uBlobEdge.x) + uBlobEdge.y + (uBlobEdge.z > 0.0 ? uBlobEdge.w : 0.0);
  vec3 sum = vec3(0.0);
  for (int i = 0; i < MAX_BLOBS; i++) {
    if (float(i) >= uBlobCount) break;
    vec3 P = uBlobPos[i];
    if (!seesOutside(P, uSunDir)) continue;
    vec3 A = uBlobAxis[i] - d * dot(uBlobAxis[i], d);
    if (dot(A, A) < 1e-6) continue;
    A = normalize(A);
    vec3 L = d * cos(uBlobBeam.z) + cross(A, d) * sin(uBlobBeam.z);
    vec3 v = p - P;
    float s = dot(v, L);
    if (s <= 0.0) continue;
    float c = dot(n, -L);
    if (c <= 0.0) continue;
    float R = r0 + uBlobBeam.y * s;
    vec3 w = v - L * s;
    vec2 xy = vec2(dot(w, A), dot(w, cross(L, A))) / R;
    float r = length(xy);
    if (r > reach) continue;
    float th = atan(xy.y, xy.x + 1e-6);
    float ph = float(i) * 2.399, t = uBlobShape.y;
    float rr = 1.0 + uBlobShape.x * (0.5 * sin(2.0 * th + ph + t) + 0.3 * sin(3.0 * th + 1.7 * ph - 0.8 * t) + 0.2 * sin(5.0 * th + 2.3 * ph + 1.3 * t));
    vec3 m = organicEdge(r - rr, uBlobEdge, uBlobLook) * pastelTint(xy + ph, 0.5 * t, uBlobShape.z);
    sum += m * ((r0 * r0) / (R * R) * c * cloudTrans(P));
  }
  return uSunE * (uBlobBeam.w * sum);
}

// プリズムで日差しに足す光（A・B・D と G。C と F は日差しそのものを置き換えるので sunLight で扱う）
vec3 prismLight(vec3 p, vec3 n) {
  return patternLight(p, n) + blobLight(p, n);
}
bool panelOn() { return uPrismOn > 0.5 && uPrismPattern > 1.5 && uPrismPattern < 2.5; }
vec3 causticRGB(int f, vec3 p, vec3 n) {
  float c = causticAt(f, p);
  if (uPrismCaus <= 0.0) return vec3(c);
  vec3 s = uSunDir - n * dot(uSunDir, n);
  vec3 d = dot(s, s) > 1e-6 ? normalize(s) : (abs(n.y) > 0.5 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0));
  // 面の縁（隣の面との境目）に近い所は、ずらして読む所が面の外にはみ出すので、色のずれを消していく
  vec3 q = min(p - uRoomMin, uRoomMax - p) + abs(n) * 1e3;
  float rim = smoothstep(0.0, max(uPrismFadeM, 0.1), min(q.x, min(q.y, q.z)));
  return mix(vec3(c), vec3(causticAt(f, p + d * uPrismCaus), c, causticAt(f, p - d * uPrismCaus)), rim);
}
// 水盤の底の光の揺らぎ。プリズムのときは、赤・緑・青を日差しの向きに少しずつずらして読む。
// 色のずれは fade（日なたの奥で 1、日なたと影の境目に近づくと 0）だけ効かせる
vec3 causticBottomRGB(vec3 b, float fade) {
  float c = causticBottom(b);
  if (fade <= 0.0 || uPrismCaus <= 0.0) return vec3(c);
  vec2 s = uSunDir.xz;
  vec2 d = (dot(s, s) > 1e-6 ? normalize(s) : vec2(1.0, 0.0)) * uPrismCaus;
  vec3 rgb = vec3(causticBottom(b + vec3(d.x, 0.0, d.y)), c, causticBottom(b - vec3(d.x, 0.0, d.y)));
  return mix(vec3(c), rgb, fade);
}
// 水面の点 o が、日なたの奥にどれだけ入っているか（0〜1）。o のまわりの半径 uPrismFadeM の輪の 8 点と o で、窓を通して太陽が見えるかを数え、
// 全部見えれば 1、半分（ちょうど境目）以下なら 0。境目から日なたへ uPrismFadeM くらいの幅で、なめらかに 0 → 1 になる（uPrismFadeM = 0 なら、o だけで決まる）
float sunInterior(vec3 o) {
  float v = seesOutside(o, uSunDir) ? 1.0 : 0.0;
  for (int k = 0; k < 8; k++) {
    float a = 0.7854 * float(k);
    if (seesOutside(o + vec3(cos(a), 0.0, sin(a)) * uPrismFadeM, uSunDir)) v += 1.0;
  }
  // 水盤の縁（壁ぎわ）でも消す（色ごとにずらして読む所が、水盤の外にはみ出さないように）
  float rim = min(min(o.x - uRoomMin.x, uRoomMax.x - o.x), min(o.z - uRoomMin.z, uRoomMax.z - o.z));
  return smoothstep(0.5, 1.0, v / 9.0) * smoothstep(0.0, max(uPrismFadeM, 0.1), rim);
}

vec3 sunDirect(vec3 p, vec3 n) {
  if (uSunE.x + uSunE.y + uSunE.z <= 0.0) return vec3(0.0);
  float sum = 0.0;
  int np = int(uSunPts); // 太陽の円盤の点の数（既定 12。軽くするときは減らす）
  for (int k = 0; k < 12; k++) {
    if (k >= np) break;
    vec2 u = vec2((float(k) + 0.5) / float(np), fract(float(k) * 0.618034));
    vec3 l = sunDirAt(u);
    float c = dot(n, l);
    if (c > 0.0 && seesOutside(p, l)) sum += c;
  }
  return sum > 0.0 ? uSunE * (sum / float(np) * cloudTrans(p)) : vec3(0.0);
}
// 画面に出すときの直射日光（プリズムを含む。C のときは、板で曲がった日差しに置き換える）
vec3 sunLight(vec3 p, vec3 n) {
  if (panelOn()) return panelLight(p, n) + blobLight(p, n);
  vec3 sun = uOrgOn > 0.5 ? organicSun(p, n) : sunDirect(p, n);
  if (uGlassMask > 0.5 && sun.x + sun.y + sun.z > 0.0) sun *= glassSunFactor(p, uSunDir, true); // ガラスを通った日差し（色・光の網目・虹）
  if (uShimOn > 0.0 && sun.x + sun.y + sun.z > 0.0) sun *= shimmer(p, n);
  return (sun + prismLight(p, n)) * uSurfGain.w; // 日だまりの明るさ
}

// 照り返しの成分を、同じ面の近くの画素どうしでならす
vec3 smoothedIndirect(vec2 px, int face, vec3 pc) {
  vec3 center = texture(uAccum, px / uRes).rgb;
  if (uStride <= 0.0) return center;
  vec3 sum = vec3(0.0);
  float wsum = 0.0;
  int rad = int(uSmoothR); // ならす範囲の半径（既定 3 = 7×7）
  for (int j = -3; j <= 3; j++) {
    for (int i = -3; i <= 3; i++) {
      if (abs(i) > rad || abs(j) > rad) continue;
      if (i == 0 && j == 0) { sum += center; wsum += 1.0; continue; }
      // 読む位置を画素ごと・点ごとにばらばらに少しずらす（決まった間隔のままだと、平均の本数が少ない間に格子の模様が見える）。真ん中はずらさない
      vec2 ij = vec2(float(i), float(j));
      vec2 jt = i == 0 && j == 0 ? vec2(0.0) : fract(sin(vec2(dot(px + ij * 7.13, vec2(12.9898, 78.233)), dot(px - ij.yx * 3.71, vec2(39.346, 11.135)))) * 43758.5453) - 0.5;
      vec2 q = px + (ij + 0.9 * jt) * uStride;
      if (q.x < 0.0 || q.y < 0.0 || q.x > uRes.x || q.y > uRes.y) continue;
      int f; vec3 p, d;
      if (!primaryHit(q, f, p, d) || f != face || inWindow(f, p) || onScreen(f, p) != onScreen(face, pc)) continue;
      vec3 dp = p - pc;
      float w = exp(-float(i * i + j * j) / 8.0 - dot(dp, dp) / (2.0 * uSigmaP * uSigmaP));
      sum += w * texture(uAccum, q / uRes).rgb;
      wsum += w;
    }
  }
  return wsum > 0.0 ? sum / wsum : center;
}

// 水面に映った部屋の面の明るさ（照り返しの成分は、その点が画面に映っていればその画素の値を使う）
vec3 surfaceRadiance(int f, vec3 q, vec3 fallback) {
  vec3 n = inwardNormal(f, q);
  vec3 a = albedo(f, q);
  vec3 ind = fallback;
  vec4 c = uViewProj * vec4(q, 1.0);
  if (c.w > 0.0) {
    vec2 uv = c.xy / c.w * 0.5 + 0.5;
    if (all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)))) ind = texture(uAccum, uv).rgb;
  }
  return a * ind + a / PI * (lightSat(crossSurface(q, sunLight(q + n * EPS, n), curtainLight(q + n * EPS, n)) + uSunE * causticRGB(f, q, n)) + spotIrradiance(q + n * EPS, n)) + screenLight(f, q, 2.0) + ambientPanel(f, q);
}

// 水盤の底に届く日差し。C（プリズムの板）のときは、板で曲がった日差し（水面の揺らぎは省く）
// E：水盤の日だまりの縁をずらす、ゆっくり進む大きな波（-1〜1 くらい）。向きの違う 3 つの波を重ね、少しゆがめて丸みを出す
float waveEdge(vec2 xz) {
  float k = 6.2832 / uWaveShape.y, t = uWaveShape.z;
  vec2 q = xz + 0.08 * uWaveShape.y * vec2(sin(xz.y * k * 0.7 + 0.3 * t), sin(xz.x * k * 0.6 - 0.4 * t));
  return 0.5 * sin(dot(q, vec2(0.8, 0.6)) * k - t) + 0.3 * sin(dot(q, vec2(-0.5, 0.87)) * k * 1.37 - 1.21 * t + 1.3)
    + 0.2 * sin(dot(q, vec2(0.96, -0.28)) * k * 2.11 - 1.6 * t + 0.4);
}
// E・F のときは、光の揺らぎ c を、縁の光の割合 edge（色ごと）で置き換える（日だまりの外へ広がった所は、平らな水面を通った日差しの量 flatSun）
vec3 bottomSun(vec3 b, float fade, vec3 edge, float flatSun, float inner) {
  vec3 top = vec3(b.x, EPS, b.z), up = vec3(0.0, 1.0, 0.0);
  if (panelOn()) return panelLight(top, up) * 0.97 + blobLight(top, up);
  vec3 c = causticBottomRGB(b, fade);
  if (uWaveOn > 0.5 || uOrgOn > 0.5) c = mix(vec3(flatSun), c, inner) * edge;
  if (uGlassMask > 0.5 && c.x + c.y + c.z > 0.0) c *= glassSunFactor(top, uSunDir, true);
  if (uShimOn > 0.0 && c.x + c.y + c.z > 0.0) c *= shimmer(top, up);
  return uSunE * c + prismLight(top, up);
}

// 水盤のくぼみの壁（STEP の床の穴の壁。src/room/gpu.ts と同じ）。o から d へ進んで壁に当たるまでの距離（w）と、壁の内向きの向き（xyz）。
// o がくぼみの外（穴の縁）なら、すぐ当たる
vec4 poolPitWall(vec3 o, vec3 d) {
  vec4 r = uPoolRect;
  if (o.x < r.x || o.x > r.y || o.z < r.z || o.z > r.w) return vec4(normalize(vec3(-d.x, 0.0, -d.z) + vec3(1e-6)), 0.0);
  vec4 h = vec4(0.0, 0.0, 0.0, 1e9);
  if (d.x > 1e-6) { float t = (r.y - o.x) / d.x; if (t < h.w) h = vec4(-1.0, 0.0, 0.0, t); }
  if (d.x < -1e-6) { float t = (r.x - o.x) / d.x; if (t < h.w) h = vec4(1.0, 0.0, 0.0, t); }
  if (d.z > 1e-6) { float t = (r.w - o.z) / d.z; if (t < h.w) h = vec4(0.0, 0.0, -1.0, t); }
  if (d.z < -1e-6) { float t = (r.z - o.z) / d.z; if (t < h.w) h = vec4(0.0, 0.0, 1.0, t); }
  return h;
}
// くぼみの壁の点 w（水の中）に届く日差し。水面で屈折した日差しが、水面のくぼみの上の所から入り、壁を向いた面を照らす（光の網目は入れない）
vec3 pitWallSun(vec3 w, vec3 n) {
  if (uSunE.x + uSunE.y + uSunE.z <= 0.0 || uSunDir.y <= 0.0) return vec3(0.0);
  vec3 ts = refract(-uSunDir, vec3(0.0, 1.0, 0.0), 1.0 / IOR);
  float c = dot(n, -ts);
  if (c <= 0.0) return vec3(0.0);
  float s = w.y / min(ts.y, -1e-3);
  vec3 e = w - ts * s;
  vec4 r = uPoolRect;
  if (e.x < r.x || e.x > r.y || e.z < r.z || e.z > r.w) return vec3(0.0);
  vec3 e0 = vec3(e.x, EPS, e.z);
  if (!seesOutside(e0, uSunDir)) return vec3(0.0);
  vec3 k = uSunE * (c * (1.0 - fresnelWater(uSunDir.y)) * cloudTrans(e0)) * exp(-WATER_ABS * s);
  if (uGlassMask > 0.5) k *= glassSunFactor(e0, uSunDir, false);
  return k;
}

// I を真上の別の光にしたとき、水盤の底 b に届く光（真下へ進む光は水面で曲がらないので、真上の水面の所で模様を読む。水の吸収は呼ぶ側で掛ける）
vec3 curtainBottom(vec3 b) {
  if (uCurtOn < 0.5 || !curtAbove()) return vec3(0.0);
  return curtainLight(vec3(b.x, EPS, b.z), vec3(0.0, 1.0, 0.0)) * ((1.0 - fresnelWater(1.0)) * objShade(b));
}

// 水盤：水面で反射する光と、屈折して底から戻る光を、反射の割合（フレネル）で混ぜる
vec3 poolRadiance(vec3 p, vec3 d, vec3 ind) {
  // 壁の下が開いているときは、つながる面に近いほど窓の外の海と同じ波（WebGL2 の海は正弦波）
  float kSea = poolSeaInflow(p.xz);
  vec3 hwp = poolWave(p.xz);
  if (kSea > 1e-3) hwp = mix(hwp, seaSurface(p.xz, distance(uCamPos, p) * uPixAngle / sqrt(max(-d.y, 1e-3))).xyz, kSea);
  hwp += fishRipple(p.xz);
  vec3 n = waveNormal(hwp);
  float F = fresnelWater(dot(-d, n));
  // 屈折して底へ。水に吸収されて、深いほど青緑になる（見る光の道のりと、日差しが底まで届く道のり）
  vec3 rd = refract(d, n, 1.0 / IOR);
  float tb = (-uPoolDepth - p.y) / min(rd.y, -1e-3);
  vec3 b = p + rd * tb;
  vec3 absorb = exp(-WATER_ABS * (tb + uPoolDepth));
  // 光の揺らぎのにじみ（A〜D）は、日なたと影の境目・水盤の縁で消す。
  // E：日差しが底の b へ届くときに水面を通った所で、日だまりの縁（窓の縁）からの距離を進む波でずらし、縁の光（虹色の帯と、外へ広がる光）を求める
  float fade = 0.0, flatSun = 0.0, inner = 1.0;
  vec3 edge = vec3(1.0);
  if (uPrismOn > 0.5 && (uPrismCaus > 0.0 || uWaveOn > 0.5 || uOrgOn > 0.5) && uSunE.x + uSunE.y + uSunE.z > 0.0) {
    vec3 ts = refract(-uSunDir, vec3(0.0, 1.0, 0.0), 1.0 / IOR);
    vec3 entry = b - ts * (b.y / min(ts.y, -1e-3));
    vec3 e0 = vec3(entry.x, EPS, entry.z);
    if (uPrismCaus > 0.0) fade = sunInterior(e0);
    if (uWaveOn > 0.5 || uOrgOn > 0.5) {
      vec2 qw;
      float pd = windowSd(e0, qw);
      if (uWaveOn > 0.5) edge = organicEdge(pd + uWaveShape.x * waveEdge(entry.xz), uWaveEdge, uWaveLook);
      else {
        // F（E がオフのとき）：部屋の面と同じく、窓の面の上の揺らぎで縁をずらす
        vec2 qs = qw / uOrgShape.y;
        edge = organicEdge(pd + uOrgShape.x * orgNoise(qs, uOrgShape.z), uOrgEdge, uOrgLook) * pastelTint(qs * 0.3 + 3.1, uOrgShape.z * 0.5, uOrgShape.w);
      }
      flatSun = max(uSunDir.y, 0.0) * (1.0 - fresnelWater(uSunDir.y)) * cloudTrans(e0);
      inner = smoothstep(0.0, -0.15, pd); // 日だまりの縁の近くは、光の揺らぎの画像の縁が見えないよう平らな水面の値に
    }
  }
  vec3 lb = texAlbedo(3, b, vec3(${POOL_ALBEDO.toFixed(3)}), -1.0) / PI * ((lightSat(bottomSun(b, fade, edge, flatSun, inner) * objShade(b) + curtainBottom(b)) + PI * ind) * absorb + spotBottom(b) * exp(-WATER_ABS * tb));
  // 底に着く前にくぼみの壁に当たれば、壁の色（日差し・まわりの光・ライト）
  vec4 pw = poolPitWall(p, rd);
  if (pw.w <= 0.0) {
    // くぼみの外（床の板の上の水面）：上向きの床として、ふつうの床と同じ日差しを受ける
    vec3 top = vec3(p.x, EPS, p.z);
    lb = min(texAlbedo(3, top, vec3(${POOL_ALBEDO.toFixed(3)}), -1.0) * uSurfGain.y, vec3(0.95)) / PI * (lightSat(sunLight(top, vec3(0.0, 1.0, 0.0))) * (1.0 - fresnelWater(max(uSunDir.y, 0.0))) + PI * ind + spotBottom(top));
  } else if (pw.w < tb) {
    vec3 w = p + rd * pw.w;
    lb = texAlbedo(3, w, vec3(${POOL_ALBEDO.toFixed(3)}), -1.0) / PI * ((pitWallSun(w, pw.xyz) + PI * ind * exp(-WATER_ABS * -w.y)) + spotBottom(w)) * exp(-WATER_ABS * pw.w);
  }
  // 海とつながる面を、底に着く前に抜けると、その先は深い海の水（窓の外の海の水の色）。ガラスで仕切るときはガラスの色を掛ける
  int wf;
  float tw = poolSeaWall(p, rd, wf);
  if (tw < tb) lb = uPoolSea < 1.5 ? uSeaBody * uGlassTintF[wf] : uSeaBody;
  // 底・壁より手前に魚・植物があれば、その色（水の中の道のりの分、吸収される）
  vec4 fu = objUnder(p, d, rd, ind);
  if (fu.w < min(tb, min(pw.w, tw))) lb = fu.rgb * exp(-WATER_ABS * fu.w);
  // 反射：窓の外（空・海と、映り込んだ太陽のきらめき）か、部屋の面
  vec3 rr = reflect(d, n);
  rr.y = abs(rr.y); // 海の波が入った急な波では、跳ね返りが下を向くことがある（窓の外の海と同じく、上へ折り返す）
  vec3 o = vec3(p.x, EPS, p.z);
  int f2;
  float t2 = exitRoom(o, rr, f2);
  vec3 q = o + rr * t2;
  vec3 lr;
  if (inWindow(f2, q)) {
    // 映り込んだ太陽のきらめき
    lr = outsideRadiance(q, rr) + uSunE * (sunLobe(rr) * glintTrans(q));
  } else {
    lr = surfaceRadiance(f2, q, ind);
  }
  lr += spotLamp(o, rr, t2); // 水面に映るライトのきらめき
  return (1.0 - F) * lb * uLightGain.z + F * lr * uLightGain.y; // 水を通して見える底・水面の映り込みの明るさ
}

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
vec3 toSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// ガラスの壁：外の景色（空・海）を透かし、部屋の中を映す。映る割合はフレネル反射（ガラスの屈折率 1.5、真正面で約 4%）。
// 斜めに見るほどガラスの中を長く通るので、ガラスの色（わずかな緑）が濃くなる。
// 映り込みは、画素の光線をガラスで反射させた先を、ふつうの画素と同じ処理で描いて、反射の割合を掛ける（水盤などの処理を 2 つ持たないため）
float glassFresnel(float c) { return 0.04 + 0.96 * pow(1.0 - c, 5.0); }
vec3 glassTint(int f, float c) { return pow(uGlassTintF[f], vec3(1.0 / max(c, 0.2))); }

// 無限大か NaN（GPU によっては isnan が最適化で消えるので、ビットで調べる）
bool isBad(vec3 v) {
  uvec3 e = floatBitsToUint(v) & uvec3(0x7f800000u);
  return any(equal(e, uvec3(0x7f800000u)));
}

// 画素の中の 1 点（q）の明るさ：窓の外・反射率・直射日光・光の揺らぎ
vec3 subSample(vec2 q, vec3 ind, bool hit, int f, vec3 p, vec3 d) {
  if (!hit) return OUTSIDE;
  vec3 lamp = spotLamp(uCamPos, d, distance(uCamPos, p)); // ライトの器具そのもの
  if (lamp.x + lamp.y + lamp.z > 0.0) return lamp;
  // 水面から上に出た魚（はねている間）・植物
  if (uObjOn > 0.5) {
    vec4 fl, fa;
    objLoad(q, fl, fa);
    if (fa.a > 0.5 && fl.w < 0.0 && -fl.w < distance(uCamPos, p)) return fl.rgb + fa.rgb * ind;
  }
  // ガラスの壁：透けた外の景色を足し、光線を反射させて、その先を下の処理で描く（反射の割合 w を掛ける）
  float w = 1.0;
  vec3 ind2 = ind;
  vec3 col = vec3(0.0);
  bool viaGlass = false;
  if (isGlass(f, p)) {
    viaGlass = true;
    // 表面の形：傾きで面の向きを傾け（映り込みがゆがむ）、透けて見える向きを (n−1)·∇h だけ曲げる（外の景色がゆがむ）。虹がオンなら色ごとに曲げ方を変える
    int gf = dirOf(f); // ガラスの設定は向きの番号ごと（曲面の部屋の開口も）
    vec2 gg; vec3 gH;
    glassWaves(gf, glassUV(gf, p), gg, gH);
    vec3 tu, tv;
    glassAxes(gf, p, tu, tv);
    vec3 slope = gg.x * tu + gg.y * tv;
    vec3 gn = normalize(inwardNormal(f, p) - slope);
    float c = clamp(dot(-d, gn), 0.0, 1.0);
    w = glassFresnel(c);
    gCloudHQ = true; // ガラス越しに直接見える空：選んだ雲の描き方
    cloudFromHalf(normalize(d + 0.5 * slope));
    vec3 lt = outsideRadiance(p, normalize(d + 0.5 * slope));
    if (uGlassWaveB[gf].x > 0.0 && uGlassWaveA[gf].x > 0.5) {
      float dd = 0.012 * uGlassWaveB[gf].x * 0.5;
      lt = vec3(outsideRadiance(p, normalize(d + (0.5 - dd) * slope)).r, lt.g, outsideRadiance(p, normalize(d + (0.5 + dd) * slope)).b);
    }
    gCloudHQ = false;
    col += (1.0 - w) * (lt + nightLights(p, normalize(d + 0.5 * slope)) + sunDisk(p, normalize(d + 0.5 * slope))) * glassTint(gf, c);
    vec3 o2 = p + gn * EPS;
    d = reflect(d, gn);
    float t2 = exitRoom(o2, d, f);
    p = o2 + d * t2;
    col += w * spotLamp(o2, d, t2);
    if (inWindow(f, p)) return col + w * (outsideRadiance(p, d) + nightLights(p, d) + uSunE * (sunLobe(d) * cloudTrans(p)));
    // 映った所の照り返しは、その所が画面に映っていればその画素の値を使う
    vec4 cc = uViewProj * vec4(p, 1.0);
    vec2 uv = cc.xy / max(cc.w, 1e-6) * 0.5 + 0.5;
    if (cc.w > 0.0 && all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)))) ind2 = texture(uAccum, uv).rgb;
  }
  if (inWindow(f, p)) {
    gCloudHQ = !viaGlass; // 窓越しに直接見える空だけ、選んだ雲の描き方（ガラスに映った空は軽い計算）
    if (!viaGlass) cloudFromHalf(d);
    vec3 r = col + outsideRadiance(p, d) + nightLights(p, d) + sunDisk(p, d);
    gCloudHQ = false;
    return r;
  }
  if (uPoolOn == 1 && f == 3) return col + w * poolRadiance(p, d, ind2);
  vec3 n = inwardNormal(f, p);
  vec3 a = albedo(f, p);
  return col + w * (a * ind2 + a / PI * (lightSat(crossSurface(p, sunLight(p + n * EPS, n), curtainLight(p + n * EPS, n)) + uSunE * causticRGB(f, p, n)) + spotIrradiance(p + n * EPS, n)) + screenLight(f, p, -1.0) + ambientPanel(f, p));
}

// ---- 構造を見る（デバッグ。パネル「構造を見る」・?debug=reflect / through）----
// 視線が最後にどこへ行くかを色で塗り分ける（光の計算はしない）。凡例は src/ui/room.ts の DEBUG_LEGEND
vec3 debugGray(int f, vec3 p) { vec3 n = inwardNormal(f, p); return vec3(0.16 + 0.1 * abs(n.y) + 0.05 * abs(n.x)); }
vec3 debugWhere(int f, vec3 p, vec3 d) {
  if (inWindow(f, p)) {
    if (d.y >= 0.0) {
      // 太陽（夜は月）の向きから 1° 以内：黄。簡単な雲の模様（雲の影と同じ）で隠れるなら橙
      if (uSunDir.y > 0.0 && dot(d, uSunDir) > 0.99985) return cloudOnly(p) < 0.5 ? vec3(1.0, 0.45, 0.05) : vec3(1.0, 0.92, 0.1);
      return vec3(0.45, 0.75, 1.0);                       // 空
    }
    if (uSeaOn == 0) return vec3(0.45, 0.4, 0.3);           // 地面
    // 海：太陽（月）の真下の方位から左右 3° 以内（波で跳ね返った光の道ができる帯）は黄緑
    if (uSunDir.y > 0.0 && dot(normalize(d.xz), normalize(uSunDir.xz)) > 0.99863) return vec3(0.7, 1.0, 0.3);
    return vec3(0.05, 0.5, 0.55);
  }
  float k = 0.7 + 0.3 * abs(dot(inwardNormal(f, p), d));
  if (f >= 1088) return k * vec3(0.55);                   // 曲面の部屋の面
  if (f >= 1064) return k * vec3(0.95, 0.15, 0.25);       // 窓枠の開口の内側（厚みの所）
  if (f >= 1056) return k * vec3(0.6, 0.38, 0.18);        // 窓枠の板
  if (f >= 1024) return k * vec3(0.6, 0.35, 0.85);        // 角の丸み（R）
  if (f >= 8) return k * vec3(0.3, 0.75, 0.35);           // 部屋の中の物
  if (f == 3) return k * vec3(0.3);                       // 床
  return k * vec3(0.55);                                  // 壁・天井
}
vec3 debugView(vec2 q) {
  int f; vec3 p, d;
  if (!primaryHit(q, f, p, d)) return vec3(0.05);
  bool glass = isGlass(f, p);
  vec3 slope = vec3(0.0), gn = inwardNormal(f, p);
  if (glass) {
    int gf = dirOf(f);
    vec2 gg; vec3 gH;
    glassWaves(gf, glassUV(gf, p), gg, gH);
    vec3 tu, tv;
    glassAxes(gf, p, tu, tv);
    slope = gg.x * tu + gg.y * tv;
    gn = normalize(gn - slope);
  }
  if (uDebugView < 1.5) {
    if (!glass) return debugGray(f, p);
    vec3 o2 = p + gn * EPS, d2 = reflect(d, gn);
    int f2;
    float t2 = exitRoom(o2, d2, f2);
    return debugWhere(f2, o2 + d2 * t2, d2);
  }
  if (!inWindow(f, p)) return debugGray(f, p);
  return debugWhere(f, p, glass ? normalize(d + 0.5 * slope) : d);
}

void main() {
  vec2 px = gl_FragCoord.xy;
  gView = true;
  gCloudDone = false;
  if (uDebugView > 0.5) { fragColor = vec4(debugView(px), 1.0); return; }
  gJit = fract(sin(dot(px, vec2(41.37, 289.13))) * 24634.6345); // 規則的な模様にならない、画素ごとのずらし
  int fc; vec3 pc, dc;
  bool hitC = primaryHit(px, fc, pc, dc);
  vec3 ind = hitC && !inWindow(fc, pc) ? smoothedIndirect(px, fc, pc) : vec3(0.0);

  // 画素の中の 4 点で求める（縁のギザギザを抑える）。計算が壊れた点（NaN・無限大）は捨て、残りの点で埋める
  // （Windows の GPU では、うねりのあるガラスの所で、まれに壊れた値が出て黒い点や線になった。WebGPU 版と同じ）
  vec3 col = vec3(0.0);
  float good = 0.0;
  int ns = int(uSubN); // 4（既定）か 1（軽くするとき。画素の真ん中の 1 点）
  for (int k = 0; k < 4; k++) {
    if (k >= ns) break;
    vec2 o = ns == 1 ? vec2(0.0) : vec2(k == 1 || k == 3 ? 0.25 : -0.25, k >= 2 ? 0.25 : -0.25);
    int f = fc; vec3 p = pc, d = dc;
    bool hit = hitC;
    if (ns != 1) hit = primaryHit(px + o, f, p, d);
    vec3 c = subSample(px + o, ind, hit, f, p, d);
    if (!isBad(c)) { col += c; good += 1.0; }
  }
  col *= 4.0 / max(good, 1.0);
  if (uCurtOn > 0.5 && uCurtLook.x > 0.0) col += curtainBlur(px / uRes); // I：光のカーテンの筋（小さい画像をぼかして引き伸ばす）
  col = max(col, vec3(0.0)) * (0.25 * uExposure); // プリズムで白を減らした所が負にならないように
  col = toSrgb(aces(col));
  float nz = fract(sin(dot(px, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  fragColor = vec4(col + nz / 255.0, 1.0);
}
`;

// I：光のカーテンの筋だけを、画面の縦横 1/uCurtDiv の小さい画像で求める（筋はぼんやりした光なので、小さく求めて引き伸ばしても見え方はほぼ変わらない）。
// 画面に出す段階（displayFrag）の関数をそのまま使い、main だけを差し替える
const curtainFrag = displayFrag.slice(0, displayFrag.indexOf('void main() {')) + /* glsl */ `
void main() {
  // 小さい画像の画素の中で、毎フレーム少しずつずらした位置に当たる、画面の画素の位置（前のフレームと混ぜて、細かい網目を平均して拾う）
  vec2 px = (gl_FragCoord.xy + uCurtJit.xy) * uCurtDiv;
  gView = true;
  int fc; vec3 pc, dc;
  bool hit = primaryHit(px, fc, pc, dc);
  // 前のフレームの筋と混ぜる（描き先の混ぜ方で、新しい値を 1 − 残す割合 の重みで重ねる）
  fragColor = vec4(lightSat(curtainAir(uCamPos, dc, hit ? distance(uCamPos, pc) : 1e3, gl_FragCoord.xy)), 1.0 - uCurtJit.w);
}
`;

// 窓越しに見える雲（光のふり・立体）だけを、画面の縦横 1/uCloudDiv の画像で求める（perf.cloudHalf）。
// 画素ごとのカメラの向きの雲を入れておき、画面に出す段階で、見える向きから読む。main だけを差し替える
const cloudFrag = displayFrag.slice(0, displayFrag.indexOf('void main() {')) + /* glsl */ `
void main() {
  vec2 px = gl_FragCoord.xy * uCloudDiv;
  gView = true;
  gJit = fract(sin(dot(px, vec2(41.37, 289.13))) * 24634.6345);
  vec2 ndc = px / uRes * 2.0 - 1.0;
  vec4 v = uProjInv * vec4(ndc, 1.0, 1.0);
  vec3 d = normalize((uCamWorld * vec4(v.xyz / v.w, 0.0)).xyz);
  fragColor = cloudChosen(uCamPos, d);
}
`;

/** room モードを描く方式（WebGL2 版・WebGPU 版で共通） */
export interface RoomRenderer {
  setProfiling(on: boolean): void;
  perf(): RoomPerfReport;
  readonly canvas: HTMLCanvasElement;
  resize(w: number, h: number): void;
  render(frame: RoomFrame): void;
  /** 積んだ描画の命令を GPU が終えるまで待つ（重さを測るため） */
  finish(): Promise<void>;
  dispose(): void;
}

// ---- 水盤の魚・植物：画面に出す段階の前に、魚・植物だけを画像に描く（src/room/gpu.ts と同じ）----
// 魚の体のくねり・見える位置・光・影の位置。描く物ごとの値（置く行列・魚か・つや・裏も表とするか）は uObj*
const FISH_GLSL = /* glsl */ `
uniform mat4 uObjModel;
uniform float uObjKind;   // 0 = 魚（体をくねらせる）、1 = 動かない物
uniform float uObjSpec;   // 日差しのつやの強さ
uniform float uObjTwo;    // 1 = 裏からも表として明るさを求める（葉のような薄い面）
vec2 rot2(float a, vec2 v) { float c = cos(a), s = sin(a); return vec2(c * v.x - s * v.y, s * v.x + c * v.y); }
// 形は長さ 1・頭 +z・背 +y。body は尾 0〜頭 1。尾の側ほど大きく動く（mask）
void fishBend(inout vec3 p, inout vec3 n) {
  float t = uFishSwim.x;
  float amp = uFishSwim.y;
  float body = p.z + 0.5;
  float mask = smoothstep(0.3, 1.0, 1.0 - body);
  // 横揺れ（体ぜんたいが左右に動く）と首振り（体ぜんたいが y 軸のまわりに少し回る）
  p.x += cos(t) * 0.02 * amp;
  float pv = cos(t) * 0.08 * amp;
  p.xz = rot2(pv, p.xz);
  n.xz = rot2(pv, n.xz);
  // 頭から尾へ伝わる波と、ねじれ（尾の側だけ）
  float ph = t + body * 3.0;
  p.x += cos(ph) * mask * 0.1 * amp;
  float tw = cos(ph) * 0.25 * amp * mask;
  p.xy = rot2(tw, p.xy);
  n.xy = rot2(tw, n.xy);
}
// 水の中の点 v が、平らな水面で屈折して見える位置（xyz）と、カメラから水面を通って v に届くまでの道のり（w）。
// 水面で曲がる点は、屈折の法則（sinθ空気 = 屈折率 × sinθ水）を満たす所を二分法で探す
vec4 fishApparent(vec3 v) {
  vec3 c = uCamPos;
  if (v.y >= 0.0 || c.y <= 0.0) return vec4(v, distance(c, v));
  vec2 dxz = v.xz - c.xz;
  float R = length(dxz), h1 = c.y, h2 = -v.y;
  float lo = 0.0, hi = R;
  for (int k = 0; k < 20; k++) {
    float x = 0.5 * (lo + hi);
    float f = x / sqrt(x * x + h1 * h1) - IOR * (R - x) / sqrt((R - x) * (R - x) + h2 * h2);
    if (f > 0.0) hi = x; else lo = x;
  }
  float x = 0.5 * (lo + hi);
  vec2 dir = R > 1e-6 ? dxz / R : vec2(0.0);
  vec3 s = vec3(c.x + dir.x * x, 0.0, c.z + dir.y * x);
  float path = distance(c, s) + distance(s, v);
  return vec4(c + normalize(s - c) * path, path);
}
// 魚・植物の点 v（向き n、色 alb）が出す光：日差し（水の中では、水面で屈折し、深さの分だけ吸収される）・まわりの照明・ライト。
// 日差しの照り返し（つや）を uObjSpec の強さで足す（銀色の魚の体）
vec3 fishLight(vec3 v, vec3 n, vec3 alb) {
  vec3 up = vec3(0.0, 1.0, 0.0);
  vec3 toEye = normalize(uCamPos - v);
  vec3 sunE = vec3(0.0);
  vec3 l = uSunDir;
  vec3 e;
  if (v.y < 0.0) {
    vec3 ts = refract(-uSunDir, up, 1.0 / IOR);
    l = -ts;
    if (uSunDir.y > 0.0) {
      float ls = -v.y / max(-ts.y, 0.05);
      vec3 entry = v - ts * ls;
      if (seesOutside(vec3(entry.x, EPS, entry.z), uSunDir)) sunE = uSunE * ((1.0 - fresnelWater(uSunDir.y)) * cloudTrans(entry)) * exp(-WATER_ABS * ls);
    }
    e = spotIrradiance(v, n) * exp(-WATER_ABS * -v.y);
  } else {
    if (uSunDir.y > 0.0 && seesOutside(v, uSunDir)) sunE = uSunE * cloudTrans(v);
    e = spotIrradiance(v, n);
  }
  vec3 hv = normalize(l + toEye);
  float spec = uObjSpec * pow(max(dot(n, hv), 0.0), 40.0) * max(dot(n, l), 0.0);
  return alb / PI * (e + sunE * max(dot(n, l), 0.0)) + sunE * spec;
}
// 魚・植物の点 w の影が水盤の底に落ちる所を、影の画像の座標（-1〜1）で。水面より上の点は、日差しの向きに水面まで下ろしてから屈折させる
vec2 fishShadowPoint(vec3 w) {
  vec3 L = -uSunDir;
  if (w.y > 0.0) w += L * (w.y / max(-L.y, 1e-3));
  vec3 ts = refract(L, vec3(0.0, 1.0, 0.0), 1.0 / IOR);
  vec3 b = w + ts * ((w.y + uPoolDepth) / max(-ts.y, 1e-3));
  vec4 a = uFishArea;
  return vec2((b.x - a.x) / (a.y - a.x), (b.z - a.z) / (a.w - a.z)) * 2.0 - 1.0;
}
`;
const fishVert = /* glsl */ `
${common}
${FISH_GLSL}
uniform mat4 uViewProj;
in vec3 position;
in vec3 normal;
in vec2 uv;
out vec3 vWorld;
out vec3 vN;
out vec2 vUv;
out float vPath;
void main() {
  vec3 p = position, n = normal;
  if (uObjKind < 0.5) fishBend(p, n);
  vec3 w = (uObjModel * vec4(p, 1.0)).xyz;
  vec4 a = fishApparent(w);
  gl_Position = uViewProj * vec4(a.xyz, 1.0);
  vWorld = w;
  vN = (uObjModel * vec4(n, 0.0)).xyz;
  vUv = uv;
  vPath = a.w;
}
`;
const fishFrag = /* glsl */ `
${common}
${FISH_GLSL}
uniform sampler2D uFishColor;
in vec3 vWorld;
in vec3 vN;
in vec2 vUv;
in float vPath;
layout(location = 0) out vec4 oLight;
layout(location = 1) out vec4 oAlb;
void main() {
  vec3 alb = pow(texture(uFishColor, vUv).rgb, vec3(2.2));
  vec3 n = normalize(vN);
  // 葉のような薄い面は、見ている側を表にする
  if (uObjTwo > 0.5 && dot(n, uCamPos - vWorld) < 0.0) n = -n;
  oLight = vec4(fishLight(vWorld, n, alb), vWorld.y < 0.0 ? vPath : -vPath);
  oAlb = vec4(alb, 1.0);
}
`;
const fishShadowVert = /* glsl */ `
${common}
${FISH_GLSL}
in vec3 position;
in vec3 normal;
void main() {
  vec3 p = position, n = normal;
  if (uObjKind < 0.5) fishBend(p, n);
  gl_Position = vec4(fishShadowPoint((uObjModel * vec4(p, 1.0)).xyz), 0.0, 1.0);
}
`;
const fishShadowFrag = /* glsl */ `
precision highp float;
out vec4 oShadow;
void main() { oShadow = vec4(1.0); }
`;
/** 水盤の魚・植物の影の画像の大きさ（画素、水盤の四角を覆う） */
const FISH_SHADOW_SIZE = 1024;

export class GlRoomRenderer implements RoomRenderer {
  readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readT: THREE.WebGLRenderTarget;
  /** I：光のカーテンの筋（画面の縦横 1/CURTAIN_DIV） */
  private readonly curtainTarget: THREE.WebGLRenderTarget;
  private readonly curtainMat: THREE.ShaderMaterial;
  /** 光のカーテンの筋の画像に、前のフレームの筋が入っていないとき（作り直した直後・求めていなかった後） */
  private curtainFresh = true;
  /** 窓越しに見える雲（画面の縦横 1/uCloudDiv。perf.cloudHalf のときだけ求める） */
  private readonly cloudTarget: THREE.WebGLRenderTarget;
  private cloudDivNow = 0;
  private readonly cloudMat: THREE.ShaderMaterial;
  private writeT: THREE.WebGLRenderTarget;
  private readonly causticTargets = new Map<number, THREE.WebGLRenderTarget>();
  private readonly traceMat: THREE.ShaderMaterial;
  private readonly displayMat: THREE.ShaderMaterial;
  private readonly causticMat: THREE.ShaderMaterial;
  private readonly tri: THREE.BufferGeometry;
  private readonly quad: THREE.Mesh;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly grids: Record<'pool' | 'sea', THREE.PlaneGeometry>;
  private readonly gridMesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly gridScene = new THREE.Scene();
  private readonly screenTarget: THREE.WebGLRenderTarget;
  private screenScene: { id: string; inst: SceneInstance; gl: ReturnType<typeof glPass> } | null = null;
  private readonly core: RoomCore;
  /** 面に貼る画像の束（どの材質からも同じ物を参照する）と、送った画像の組 */
  private readonly texArr: { value: THREE.DataArrayTexture } = { value: new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1) };
  /** 星空の画像（要るようになってから作る。それまでは 1 画素の仮の画像） */
  private readonly skyTex: { value: THREE.DataTexture } = { value: new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType) };
  private texKey = '';
  /** 水盤の魚・植物：それだけを描いた画像（光と道のり・色）、影の画像、モデルの形と色の画像（モデルの id ごと） */
  private readonly fishTarget: THREE.WebGLRenderTarget;
  private readonly fishShadowTarget: THREE.WebGLRenderTarget;
  private readonly fishMat: THREE.RawShaderMaterial;
  private readonly fishShadowMat: THREE.RawShaderMaterial;
  private readonly fishScene = new THREE.Scene();
  private readonly fishShadowScene = new THREE.Scene();
  private readonly fishMesh: THREE.Mesh;
  private readonly fishShadowMesh: THREE.Mesh;
  private readonly modelGeo = new Map<string, { geo: THREE.BufferGeometry; tex: THREE.DataTexture }[]>();

  private readonly emptyCaustics = new EmptyTargetCache();
  private timer: GpuTimer | null = null;
  private profiling = false;
  private activePasses = new Set<string>();
  setProfiling(on: boolean): void {
    if (on === this.profiling) return;
    this.profiling = on;
    if (on && !this.timer) this.timer = new GpuTimer(this.renderer.getContext() as WebGL2RenderingContext, 96);
    this.timer?.reset();
  }
  private timing(label: string): void {
    this.activePasses.add(label);
    if (this.profiling) this.timer?.begin(label);
  }
  private timingEnd(): void { if (this.profiling) this.timer?.end(); }
  perf(): RoomPerfReport {
    return { supported: this.timer?.supported ?? false, approximate: /Mac|iPhone|iPad/.test(navigator.platform),
      rows: Object.entries(ROOM_PASSES).map(([id, label]) => ({ label: id === 'objects' ? '魚・植物＋影' : label, active: this.activePasses.has(id), stats: this.timer?.stats(id) ?? null })) };
  }

  constructor(core: RoomCore) {
    this.core = core;
    this.texArr.value.needsUpdate = true;
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false });
    this.renderer.setPixelRatio(1); // 画素数がそのまま計算量になるので、高解像度ディスプレイでも 1 倍で計算する
    this.renderer.autoClear = false;
    this.canvas = this.renderer.domElement;

    // 計算結果を重ねるバッファ（2 枚を交互に使う）。平均を取り続けるので 32bit 浮動小数が望ましい
    const floatType = this.renderer.extensions.has('EXT_color_buffer_float') ? THREE.FloatType : THREE.HalfFloatType;
    const makeTarget = (): THREE.WebGLRenderTarget => new THREE.WebGLRenderTarget(1, 1, {
      type: floatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false,
    });
    this.readT = makeTarget();
    this.writeT = makeTarget();
    this.curtainTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    this.cloudTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });

    // 光の揺らぎの画像（面ごと）
    for (const face of CAUSTIC_FACES) {
      this.causticTargets.set(face, new THREE.WebGLRenderTarget(CAUSTIC_SIZE, CAUSTIC_SIZE, {
        type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false,
      }));
    }
    const causTex = (face: number): THREE.Texture => this.causticTargets.get(face)!.texture;

    // スクリーンに映す映像を描く画像。遠くから見ると縮小されるので、ミップマップを作ってちらつきを抑える
    this.screenTarget = new THREE.WebGLRenderTarget(SCREEN_IMAGE.width, SCREEN_IMAGE.height, {
      minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: true, depthBuffer: false,
    });

    // 水盤の魚の画像（光と道のり・色の 2 枚に同時に描く）と影の画像
    this.fishTarget = new THREE.WebGLRenderTarget(1, 1, { count: 2, type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true });
    this.fishShadowTarget = new THREE.WebGLRenderTarget(FISH_SHADOW_SIZE, FISH_SHADOW_SIZE, { format: THREE.RedFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });

    // 値はすべて core の同じ物を参照する（core が書き換えれば、そのまま描く値になる）
    const shared = { ...core.shared, uScreenTex: { value: this.screenTarget.texture }, uTexArr: this.texArr, uSkyTex: this.skyTex };
    const causticUniforms = {
      uCausOn: core.causOn,
      uCaus0: { value: causTex(0) },
      uCaus1: { value: causTex(1) },
      uCaus2: { value: causTex(2) },
      uCaus4: { value: causTex(4) },
      uCaus5: { value: causTex(5) },
      uCausB: { value: causTex(6) },
    };
    const material = (vertexShader: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: shapeVariant(vertexShader, core.shapes, core.shell, core.cloudMethod, core.band), fragmentShader: shapeVariant(fragmentShader, core.shapes, core.shell, core.cloudMethod, core.band), depthTest: false, depthWrite: false, uniforms });
    this.traceMat = material(vert, traceFrag, { ...shared, ...causticUniforms, uPrev: { value: this.readT.texture }, ...core.trace });
    this.displayMat = material(vert, displayFrag, {
      ...shared, ...causticUniforms, uAccum: { value: this.readT.texture }, ...core.display,
      uObjTex: { value: this.fishTarget.textures[0] }, uObjAlb: { value: this.fishTarget.textures[1] }, uObjShadow: { value: this.fishShadowTarget.texture },
      uCurtTex: { value: this.curtainTarget.texture },
      uCloudTex: { value: this.cloudTarget.texture },
    });
    // 光のカーテンの段は、画面に出す段階と同じ値を使う（自分が書く画像は読まない）
    this.curtainMat = material(vert, curtainFrag, { ...this.displayMat.uniforms, uCurtTex: { value: null }, uCloudTex: { value: null } });
    // 筋は前のフレームの筋と混ぜる（新しい値 × a ＋ 前の値 ×（1 − a））
    Object.assign(this.curtainMat, { transparent: true, blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.ZeroFactor });
    this.cloudMat = material(vert, cloudFrag, { ...this.displayMat.uniforms, uCurtTex: { value: null }, uCloudTex: { value: null } });
    const raw = (vertexShader: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>): THREE.RawShaderMaterial =>
      new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: shapeVariant(vertexShader, core.shapes, core.shell, core.cloudMethod, core.band), fragmentShader: shapeVariant(fragmentShader, core.shapes, core.shell, core.cloudMethod, core.band), uniforms, side: THREE.DoubleSide });
    // 描く物ごとの値（描く前に書き換える。両方の材質で同じ物を参照する）
    const obj = { uObjModel: { value: new THREE.Matrix4() }, uObjKind: { value: 0 }, uObjSpec: { value: 0 }, uObjTwo: { value: 0 } };
    this.fishMat = raw(fishVert, fishFrag, { ...shared, ...obj, uViewProj: core.display.uViewProj, uFishColor: { value: null } });
    this.fishShadowMat = raw(fishShadowVert, fishShadowFrag, { ...shared, ...obj });
    this.fishMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.fishMat);
    this.fishShadowMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.fishShadowMat);
    for (const [scene, mesh] of [[this.fishScene, this.fishMesh], [this.fishShadowScene, this.fishShadowMesh]] as const) {
      mesh.frustumCulled = false;
      scene.add(mesh);
    }
    this.fishShadowMat.depthTest = false;
    this.fishShadowMat.depthWrite = false;
    this.causticMat = material(causticVert, causticFrag, {
      ...shared,
      uGridO: { value: new THREE.Vector3() },
      uGridU: { value: new THREE.Vector3() },
      uGridV: { value: new THREE.Vector3() },
      uWaterY: { value: 0 },
      uSource: { value: 0 },
      uMode: { value: 0 },
      uTarget: { value: 0 },
    });
    this.causticMat.side = THREE.DoubleSide; // 届いた先で網目が裏返ることがある
    this.causticMat.blending = THREE.CustomBlending;
    this.causticMat.blendEquation = THREE.AddEquation;
    this.causticMat.blendSrc = THREE.OneFactor;
    this.causticMat.blendDst = THREE.OneFactor;

    // 画面全体を覆う三角形 1 枚
    this.tri = new THREE.BufferGeometry();
    this.tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.quad = new THREE.Mesh(this.tri, this.traceMat);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);

    // 水面の網目（uv だけ使う）
    this.grids = {
      pool: new THREE.PlaneGeometry(1, 1, ...core.poolGridSegs),
      sea: new THREE.PlaneGeometry(1, 1, ...core.seaGridSegs),
    };
    this.gridMesh = new THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>(this.grids.pool, this.causticMat);
    this.gridMesh.frustumCulled = false;
    this.gridScene.add(this.gridMesh);
  }

  resize(w: number, h: number): void {
    this.renderer.setSize(w, h, false);
    this.readT.setSize(w, h);
    this.writeT.setSize(w, h);
    this.fishTarget.setSize(w, h);
    this.curtainTarget.setSize(Math.max(1, Math.ceil(w / CURTAIN_DIV)), Math.max(1, Math.ceil(h / CURTAIN_DIV)));
    this.curtainFresh = true;
    this.cloudDivNow = this.core.shared.uCloudDiv.value;
    this.cloudTarget.setSize(Math.max(1, Math.ceil(w / this.cloudDivNow)), Math.max(1, Math.ceil(h / this.cloudDivNow)));
  }

  render(frame: RoomFrame): void {
    this.activePasses.clear();
    this.timer?.poll();
    const renderer = this.renderer;
    if (this.core.textures.key !== this.texKey) this.uploadTextures();
    if (this.core.skyWanted && !this.core.skyReady) {
      const t = new THREE.DataTexture(skyData(), SKY_W, SKY_H, THREE.RGBAFormat, THREE.HalfFloatType);
      t.minFilter = THREE.LinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.needsUpdate = true;
      this.skyTex.value.dispose();
      this.skyTex.value = t;
      this.core.skyReady = true;
    }
    if (frame.screen) { this.timing('screen'); this.renderScreenImage(frame.screen); this.timingEnd(); }

    // 段階 0：水面の光の揺らぎ
    const cu = this.causticMat.uniforms;
    renderer.setClearColor(0x000000, 0);
    for (const [face, rt] of this.causticTargets) {
      if (!this.emptyCaustics.needsRender(face, frame.caustics.some((p) => p.target === face))) continue;
      this.timing(`caustic-${face}`);
      renderer.setRenderTarget(rt);
      renderer.clear(true, false, false);
      for (const p of frame.caustics) {
        if (p.target !== face) continue;
        this.gridMesh.geometry = this.grids[p.grid];
        cu['uGridO']!.value.copy(p.o);
        cu['uGridU']!.value.copy(p.u);
        cu['uGridV']!.value.copy(p.v);
        cu['uWaterY']!.value = p.y;
        cu['uSource']!.value = p.source;
        cu['uMode']!.value = p.mode;
        cu['uTarget']!.value = p.target;
        renderer.render(this.gridScene, this.quadCam);
      }
      this.timingEnd();
    }

    // 段階 1：空の光と照り返し（1 フレームおきにするときは、間のフレームは前の結果をそのまま使う）
    if (frame.trace) {
      this.timing('trace');
      this.traceMat.uniforms['uPrev']!.value = this.readT.texture;
      this.quad.material = this.traceMat;
      renderer.setRenderTarget(this.writeT);
      renderer.render(this.quadScene, this.quadCam);
      [this.readT, this.writeT] = [this.writeT, this.readT];
      this.timingEnd();
    }

    if (this.core.shared.uObjOn.value) { this.timing('objects'); this.renderObjects(); this.timingEnd(); }

    // 光のカーテンの筋を、小さい画像で求める（出すときだけ）
    const sh = this.core.shared;
    if (sh.uCurtOn.value > 0.5 && sh.uCurtLook.value.x > 0) {
      this.timing('curtain');
      // 作り直した直後・前のフレームで求めていなかったときは、前の筋がないので混ぜない
      if (this.curtainFresh) this.core.display.uCurtJit.value.w = 0;
      this.curtainFresh = false;
      this.curtainMat.uniforms['uAccum']!.value = this.readT.texture;
      this.quad.material = this.curtainMat;
      renderer.setRenderTarget(this.curtainTarget);
      renderer.render(this.quadScene, this.quadCam);
      this.timingEnd();
    } else this.curtainFresh = true;

    // 窓越しに見える雲を、小さい画像で求める（小さい解像度にするときだけ。大きさを変えたら画像を作り直す）
    if (sh.uCloudPerf.value.x > 0.5 && sh.uCloudOn.value > 0 && sh.uCloudMode.value > 0.5) {
      this.timing('clouds');
      if (sh.uCloudDiv.value !== this.cloudDivNow) {
        this.cloudDivNow = sh.uCloudDiv.value;
        this.cloudTarget.setSize(Math.max(1, Math.ceil(this.readT.width / this.cloudDivNow)), Math.max(1, Math.ceil(this.readT.height / this.cloudDivNow)));
      }
      this.cloudMat.uniforms['uAccum']!.value = this.readT.texture;
      this.quad.material = this.cloudMat;
      renderer.setRenderTarget(this.cloudTarget);
      renderer.render(this.quadScene, this.quadCam);
      this.timingEnd();
    }

    // 段階 2：画面に出す
    this.timing('display');
    this.displayMat.uniforms['uAccum']!.value = this.readT.texture;
    this.quad.material = this.displayMat;
    renderer.setRenderTarget(null);
    renderer.render(this.quadScene, this.quadCam);
    this.timingEnd();
  }

  // 水盤の魚・植物：それだけを画像に描き（光と道のり・色）、日が出ていれば水盤の底に落ちる影の画像も描く
  private renderObjects(): void {
    const renderer = this.renderer;
    const u = this.fishMat.uniforms;
    const sun = this.core.shared.uSunDir.value.y > 0;
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(this.fishShadowTarget);
    renderer.clear(true, false, false);
    renderer.setRenderTarget(this.fishTarget);
    renderer.clear(true, true, false);
    for (const o of this.core.objects) {
      u['uObjModel']!.value.fromArray(o.matrix);
      u['uObjKind']!.value = o.kind;
      u['uObjSpec']!.value = o.spec;
      u['uObjTwo']!.value = o.twoSided ? 1 : 0;
      for (const g of this.modelParts(o.model)) {
        this.fishMesh.geometry = g.geo;
        this.fishShadowMesh.geometry = g.geo;
        u['uFishColor']!.value = g.tex;
        renderer.setRenderTarget(this.fishTarget);
        renderer.render(this.fishScene, this.quadCam);
        if (sun) {
          renderer.setRenderTarget(this.fishShadowTarget);
          renderer.render(this.fishShadowScene, this.quadCam);
        }
      }
    }
  }

  // モデルの形と色の画像を作る（モデルごとに 1 度）
  private modelParts(model: RoomCore['objects'][number]['model']): { geo: THREE.BufferGeometry; tex: THREE.DataTexture }[] {
    const have = this.modelGeo.get(model.id);
    if (have) return have;
    const parts = model.parts.map(({ mesh: m, pixels: px }) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(m.normals, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(m.uvs, 2));
      geo.setIndex(new THREE.BufferAttribute(m.indices, 1));
      const tex = px ? new THREE.DataTexture(new Uint8Array(px.levels[0]!), MODEL_TEX_SIZE, MODEL_TEX_SIZE) : new THREE.DataTexture(new Uint8Array([180, 185, 190, 255]), 1, 1);
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.minFilter = px ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = !!px;
      tex.needsUpdate = true;
      return { geo, tex };
    });
    this.modelGeo.set(model.id, parts);
    return parts;
  }

  async finish(): Promise<void> {
    const gl = this.renderer.getContext();
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); // 読み出しは GPU の処理が終わるまで待つ
  }

  // 面に貼る画像を、画像の束（2D 配列テクスチャ）にまとめて送る。縮小の段は GPU で作る
  private uploadTextures(): void {
    const set = this.core.textures;
    this.texKey = set.key;
    const n = Math.max(1, set.pixels.length);
    const size = set.pixels.length ? TEX_SIZE : 1;
    const data = new Uint8Array(size * size * 4 * n);
    set.pixels.forEach((p, i) => data.set(p.levels[0]!, i * size * size * 4));
    const tex = new THREE.DataArrayTexture(data, size, size, n);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = set.pixels.length > 0;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    this.texArr.value.dispose();
    this.texArr.value = tex;
  }

  private renderScreenImage(img: RoomScreenImage): void {
    if (this.screenScene?.id !== img.def.id) {
      this.screenScene?.inst.dispose();
      this.screenScene?.gl.dispose();
      const inst = img.def.create(SCREEN_IMAGE);
      this.screenScene = { id: img.def.id, inst, gl: glPass(inst.pass) };
    }
    this.screenScene.inst.update(img.input, img.params);
    this.renderer.setRenderTarget(this.screenTarget);
    this.renderer.render(this.screenScene.gl.scene, this.screenScene.gl.camera);
  }

  dispose(): void {
    this.timer?.reset();
    this.tri.dispose();
    this.grids.pool.dispose();
    this.grids.sea.dispose();
    this.traceMat.dispose();
    this.displayMat.dispose();
    this.causticMat.dispose();
    this.fishMat.dispose();
    this.fishShadowMat.dispose();
    this.fishTarget.dispose();
    this.fishShadowTarget.dispose();
    for (const parts of this.modelGeo.values()) for (const g of parts) { g.geo.dispose(); g.tex.dispose(); }
    this.readT.dispose();
    this.writeT.dispose();
    this.curtainTarget.dispose();
    this.curtainMat.dispose();
    this.cloudTarget.dispose();
    this.cloudMat.dispose();
    for (const rt of this.causticTargets.values()) rt.dispose();
    this.screenTarget.dispose();
    this.skyTex.value.dispose();
    this.texArr.value.dispose();
    this.screenScene?.inst.dispose();
    this.screenScene?.gl.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss(); // 作り直しを繰り返しても WebGL コンテキストが溜まらないように
  }
}
