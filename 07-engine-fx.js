// =============================================================
// 07-engine-fx.js
// 噴射エフェクトシステム
//   - ship.thrusters（01-state-and-config.jsで艦種ごとに定義された
//     任意個数・任意配置のスラスター）を直接ループし、各スラスターの
//     kind（'main'/'rcs'）と出力比（04-flight-physics.js /
//     03-thruster-solver.jsが計算した ship.thrusterOutputRatios）に
//     応じてパーティクルを生成する。
//   - v01時点にあった「4方向RCS決め打ち」のノズルマッピングは廃止。
//     スラスターのposition/directionをそのまま使うため、艦種ごとの
//     スラスター配置を変えるだけで自動的にエフェクトも追従する。
//
// ship_simulatorのring-bufferプールパターンを踏襲:
//   固定容量のプールを確保し、CPU側で寿命管理、
//   GPU属性（position/size/opacity相当の色アルファ）を
//   毎フレーム一括転送する。
//
// v83: 粒子を「艦に固定した座標」（重心が原点、艦のローカル軸）で扱い、
// 粒子の描画オブジェクトを毎フレーム艦の位置・姿勢に合わせて置くようにした。
// 以前は宇宙空間の座標で扱い、艦の速度を足して動かしていたため、艦がその
// フレームで進んだあとにさらに1フレーム分先へ進んだ位置に出て、速く飛んで
// いるときや、旋回・横滑りで進む向きと艦首の向きが違うときに、噴射が
// ノズルからずれて見えた（「旋回したりするとノズルの位置がずれる」）。
// =============================================================

const EngineFx = {
  // v81: 主エンジンを複数持てる自作の艦のため、主エンジン用は多めに確保
  // （1基あたりの量は _spawnThrustFx で基数に応じて減らす）
  MAX_MAIN_PARTICLES: 1800,
  MAX_RCS_PARTICLES: 1200,

  _mainPool: null, // { points, geometry, particles: [...] }
  _rcsPool: null,

  // v84: 粒子の大きさは m（実際の大きさ）で持つ。v83までは画面のピクセル基準の値
  // （画面の解像度で見た目の太さが変わっていた）だったので、ノズルの直径を持たない
  // 艦種プリセットはその値にこの係数を掛けて、iPad（横向き）で見ていた太さに近くする
  LEGACY_SIZE_TO_M: 0.25,
  _pxPerUnit: 700,

  // -----------------------------------------------------------
  // 初期化: シーンにパーティクルシステムを追加
  // -----------------------------------------------------------
  init(scene) {
    this._mainPool = this._createPool(this.MAX_MAIN_PARTICLES, {
      color: 0x6db8ff,
      baseSize: 3.2,
    });
    this._rcsPool = this._createPool(this.MAX_RCS_PARTICLES, {
      color: 0xffe6a8,
      baseSize: 1.4,
    });

    scene.add(this._mainPool.points);
    scene.add(this._rcsPool.points);

    // v85: 主エンジン・逆噴射の炎（27-engine-plumes.js。機関の種類ごとの形）
    this._plumeRoot = new THREE.Group();
    scene.add(this._plumeRoot);

    // v85: 重力場機関の艦が浮いている密度境界面
    // v89: 面全体を光らせるのをやめ（面のあるところ・ないところで濃さが違って見えていた）、
    //   水を進む船のような引き波だけを描く（_buildWake / _updateBoundary）
    this._buildWake(scene);
  },

  // v89: 艦の形の大きさ（艦の座標: 幅 x・高さ y・長さ z と中心）。メッシュが替わったら測り直す
  // 艦のモデルの中身の目印（部品の数・頂点の数）。モデルの読み込みが終わった・差し替わったら変わる。
  //   測った形（大きさ・喫水線・表面の点）は、これが変わったら測り直す（読み込みの途中に測った形を使い続けないように）
  meshKey(ship) {
    const m = ship && ship.mesh;
    if (!m) return 0;
    let n = 0, v = 0;
    m.traverse((o) => { if (o.isMesh && o.geometry && o.geometry.attributes.position) { n++; v += o.geometry.attributes.position.count; } });
    return n * 1e9 + v;
  },
  shipBox(ship) {
    const m = ship && ship.mesh;
    if (!m) return null;
    const key = this.meshKey(ship);
    if (this._boxCache && this._boxCache.mesh === m && this._boxCache.n === key) return this._boxCache.box;
    const pos = m.position.clone(), quat = m.quaternion.clone();
    m.position.set(0, 0, 0); m.quaternion.identity(); m.updateMatrixWorld(true);
    const b = new THREE.Box3();
    m.traverse((o) => { if (o.isMesh && o.geometry && o.visible !== false && !o.userData.noBox) { if (!o.geometry.boundingBox) o.geometry.computeBoundingBox(); b.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld)); } });
    m.position.copy(pos); m.quaternion.copy(quat); m.updateMatrixWorld(true);
    const size = ship.size || 10;
    const box = b.isEmpty() ? { size: new THREE.Vector3(size * 0.15, size * 0.15, size), center: new THREE.Vector3() } : { size: b.getSize(new THREE.Vector3()), center: b.getCenter(new THREE.Vector3()) };
    this._boxCache = { mesh: m, n: key, box };
    return box;
  },

  // ---------------------------------------------------------
  // v89: 境界面の引き波（0.089.000.081 から、ケルビン波の式で描く）
  //   艦が通った跡（艦からの相対位置で覚える。まわりの速さ = 速度の基準に対して止まっている）に沿って、波の面を敷く。
  //   跡は艦と一緒に回らない: 前進から後進へ切り替えると、前の波はその場に残って消えていき、新しい波が新しい先頭から出る。
  //   船体のまわりには、喫水線（境界面で切った船体の輪郭）に沿う白波。進む向きの側が高く盛り上がる。
  //
  // 考え方（深い水を一定の速さ U で進む船。g = 重力の強さ）
  //  - 船体の喫水線の各部分が水を押しのける（進む向きに向いた面 = 押す、後ろ向きの面 = 引く）。
  //    それぞれを「波の出どころ」とみなし、出どころごとのケルビン波を足し合わせる。
  //  - 1つの出どころのケルビン波は、停留位相の式で閉じた形に解ける:
  //      点（後ろへ x・横へ y）で τ = |y|/x とすると、波の向き tanθ = t は  τ = t/(1+2t²)  の2つの解
  //        t1 = 2τ/(1+√(1-8τ²))（横波）、t2 = (1+√(1-8τ²))/(4τ)（八の字の波）
  //      位相 ψ = k0·x·(1+t²)^1.5/(1+2t²)、k0 = g/U²（基本の波長 λ0 = 2πU²/g）
  //      振れ幅 ∝ sec³θ·√(2π/|ψ''|)、ψ'' = k0·x·√(1+t²)(1-2t²)(1+t²)/(1+2t²)
  //    τ = 1/√8（19.47°）で2つの解が重なる（尖り線 = 一番目立つ線）。その外には波が無い。
  //  - 喫水の深さの効果 e^(-k·d) で、短すぎる波は弱まる。
  //  - 船体の長さに対して波長が長い（速い）ときは、出どころどうしが打ち消し合い、八の字が細くなる
  //    （実測で知られる「速い船ほど引き波の角度が狭く見える」効果が、そのまま出る）。
  //  - 横滑り・斜め航行: 出どころは喫水線の「進む向きに向いた面」になるので、波の扇は進む向きにそろい、
  //    幅は進む向きから見た船体の幅になる。後ろ側の面からは打ち消す波が出る。
  //  - 船の真後ろには、ゆっくり広がる泡の筋（乱流の跡）。
  // ---------------------------------------------------------
  WAKE_N: 64,          // 跡の点の数
  WAKE_LEN: 4.5,       // 跡の長さ（船体の長さの何倍まで）
  WAKE_LIFE: 12,       // 跡が消えるまでの時間 [s]（止まったあと）
  WAKE_OUTLINE_N: 64,  // 喫水線の輪郭の点の数（片舷）
  WAKE_SOURCES: 48,    // 波の出どころの数（重いときは自動で 32・16 に減らす）
  WAKE_ACROSS_K: 41,   // 波の面の幅方向の頂点の数
  WAKE_G: 9.81,        // 境界面の「重力」 [m/s²]（波長 λ0 = 2πU²/g）
  WAKE_FR_MAX: 0.45,   // 波長の頭打ち（フルード数。これより速いと波長は船体の長さの約 1.3 倍のまま。羽根の模様がいちばんよく見える速さ）
  _wake: null,
  _boundary: null,
  _buildWake(scene) {
    const NS = this.WAKE_SOURCES;
    const N = this.WAKE_N + 1, A = this.WAKE_ACROSS_K;
    const mk = (rows, across, strips, attrs) => {
      const nv = rows * across * strips;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(nv * 3), 3));
      for (const [k, n] of attrs) geo.setAttribute(k, new THREE.BufferAttribute(new Float32Array(nv * n), n));
      const idx = [];
      for (let r = 0; r < strips; r++) for (let i = 0; i < rows - 1; i++) for (let a = 0; a < across - 1; a++) {
        const v0 = (r * rows + i) * across + a, v1 = v0 + 1, v2 = v0 + across, v3 = v2 + 1;
        idx.push(v0, v2, v1, v1, v2, v3);
      }
      geo.setIndex(idx);
      return geo;
    };
    // --- ケルビン波の面 ---
    const kmat = new THREE.ShaderMaterial({
      uniforms: {
        uSrc: { value: Array.from({ length: NS }, () => new THREE.Vector3()) }, // x = 前へ, y = 右へ, z = 強さ
        uNS: { value: NS }, uK0: { value: 0.1 }, uDraft: { value: 1 }, uSeg: { value: 1 }, uAmp: { value: 1 }, uL: { value: 60 },
        uLight: { value: new THREE.Vector3(0.4, 0.8, -0.4).normalize() },
      },
      vertexShader: `attribute vec3 aK; varying vec3 vK;
void main() { vK = aK; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
uniform vec3 uSrc[${NS}]; uniform float uNS; uniform float uK0; uniform float uDraft; uniform float uAmp; uniform float uL; uniform vec3 uLight; uniform float uSeg;
varying vec3 vK; // x = 後ろへの距離 [m], y = 右への距離 [m], z = 強さ（速さ・消えていく割合）
// 1つの出どころの、片方の波（t = tanθ）の高さと傾き（後ろ・右への微分）を足す
void branch(float x, float ay, float sy, float t, float w, inout float h, inout vec2 gr) {
  float c2 = 1.0 + t * t, d2 = 1.0 + 2.0 * t * t;
  float psi = uK0 * x * c2 * sqrt(c2) / d2;
  float pp = uK0 * x * sqrt(c2) * (1.0 - 2.0 * t * t) * c2 / d2;
  float kx = uK0 * x;
  // 尖り線の近くは ψ''→0 で振れ幅が無限になるので、エアリー関数の大きさで頭打ちにする
  float app = max(abs(pp), 2.5 * pow(kx, 0.6667));
  float k = uK0 * c2;                      // 波数 = k0 sec²θ
  float amp = w * c2 * sqrt(c2) * sqrt(6.2832 / app) * exp(-k * uDraft - k * k * uSeg * uSeg / 12.0); // 喫水の深さ・出どころの区間の長さより短い波は弱い
  float ph = psi + (pp > 0.0 ? 0.7854 : -0.7854);
  h += amp * cos(ph);
  // 波の進む向き（cosθ, -sign(y)sinθ）に沿った傾き
  float ic = inversesqrt(c2);
  gr += -amp * sin(ph) * k * vec2(ic, -sy * t * ic);
}
void main() {
  float X = vK.x, Y = vK.y;
  float h = 0.0; vec2 gr = vec2(0.0);
  for (int i = 0; i < ${NS}; i++) {
    if (float(i) >= uNS) break;
    vec3 s = uSrc[i];
    if (s.z == 0.0) continue;
    float x = X + s.x, y = Y - s.y;
    if (x <= 0.05 * uL) continue;
    float ay = abs(y), sy = y >= 0.0 ? 1.0 : -1.0;
    float tau = ay / x;
    float D = 1.0 - 8.0 * tau * tau;
    // 尖り線の外は、波が急に消える（エアリー関数の減衰）
    float outside = D < 0.0 ? exp(-0.5 * pow(uK0 * x, 0.6667) * (-D)) : 1.0;
    D = max(D, 0.0);
    float sq = sqrt(D);
    // 出たすぐ近く（船体の真下）は式が成り立たないので、なめらかに立ち上げる
    float w = s.z * outside * (1.0 - exp(-x / (0.5 * uL)));
    branch(x, ay, sy, 2.0 * tau / (1.0 + sq), w, h, gr);
    if (tau > 1e-3) branch(x, ay, sy, (1.0 + sq) / (4.0 * tau), w, h, gr);
  }
  h *= uAmp * vK.z; gr *= uAmp * vK.z;
  // 光: 面の傾き（gr: 後ろ・右への傾き）から法線。境界面の座標では、後ろ = +z 方向へ回した向き（CPU側で合わせる）
  vec3 n = normalize(vec3(-gr.y, 1.0, -gr.x));
  float slope = length(gr);
  float lit = max(0.0, dot(n, uLight));
  float glint = pow(lit, 24.0) * 1.2;        // 光を照り返す斜面
  float shade = clamp(0.5 + 2.5 * (lit - uLight.y), 0.0, 1.0); // 光の側の斜面が明るい
  float foam = smoothstep(0.22, 0.40, slope); // 急な波の頂（崩れて白くなる）
  float crest = clamp(h / (0.02 * uL), 0.0, 1.0); // 波の山（盛り上がったところ）がほのかに光る
  float a = 0.45 * crest + clamp(slope * 1.6, 0.0, 0.6) * (0.2 + 0.8 * shade) + 0.2 * glint * clamp(slope * 5.0, 0.0, 1.0) + foam * 0.3;
  a = min(a * 0.9, 0.75);
  vec3 col = mix(vec3(0.28, 0.58, 0.92), vec3(0.85, 0.95, 1.0), clamp(foam + glint * 0.5, 0.0, 1.0));
  gl_FragColor = vec4(col * a, a);
}`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    // --- 真後ろの泡の筋・喫水線の白波（元の材質のまま）---
    const mat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: `attribute float aI; attribute vec3 aU; varying float vI; varying vec3 vU;
void main() { vI = aI; vU = aU; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform float uTime; varying float vI; varying vec3 vU;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
void main() {
  float edge = 1.0 - smoothstep(0.3, 1.0, abs(vU.x));
  float a = vI * edge;
  float foam;
  if (vU.z < 1.5) {
    // 泡の筋: まだらな泡（その場に残り、ゆっくり消える。時間で流さない）
    float n = noise(vec2(vU.x * 6.0, vU.y * 18.0)) * 0.6 + noise(vec2(vU.x * 15.0, vU.y * 45.0)) * 0.4;
    a *= smoothstep(0.25, 0.75, n + 0.25 * (1.0 - abs(vU.x)));
    foam = 1.0;
  } else {
    foam = 0.6 + 0.4 * sin(vU.y * 9.0 + uTime * 6.0);
  }
  vec3 col = mix(vec3(0.35, 0.62, 0.92), vec3(0.85, 0.95, 1.0), foam * 0.6);
  gl_FragColor = vec4(col * a, a);
}`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    const g = new THREE.Group();
    const sheet = new THREE.Mesh(mk(N, A, 1, [['aK', 3]]), kmat);
    const ribbons = new THREE.Mesh(mk(N, 5, 1, [['aI', 1], ['aU', 3]]), mat);
    const M = this.WAKE_OUTLINE_N * 2 + 1;
    const line = new THREE.Mesh(mk(M, 3, 1, [['aI', 1], ['aU', 3]]), mat);
    for (const m of [sheet, ribbons, line]) { m.frustumCulled = false; m.renderOrder = 2; g.add(m); }
    g.visible = false;
    scene.add(g);
    this._boundary = g;
    this._wake = { sheet, kmat, ribbons, line, mat, samples: [], lastEmit: null, N, M, ns: NS, slowT: 0 };
  },

  // 喫水線（境界面の高さで切った船体の輪郭）: 艦の前後の位置ごとの、左・右の端（艦の座標）。メッシュ・高さが変わったら測り直す
  _waterline(ship) {
    const m = ship.mesh, yb = ship.boundaryHeight || 0;
    const c = this._wlCache;
    const key = this.meshKey(ship);
    if (c && c.mesh === m && c.n === key && Math.abs(c.yb - yb) < 1e-6) return c.wl;
    const box = this.shipBox(ship);
    const K = 120; // 前後の位置の刻み
    const z0 = box.center.z - box.size.z / 2, z1 = box.center.z + box.size.z / 2, dz = (z1 - z0) / K || 1;
    // v89: 船体の部品だけで測る（砲塔・マストなどの突き出た部品や張り出しを入れると、船体より大きな輪郭になってしまう）:
    //   スキンでない部品のうち、前後の長さが艦の長さの半分以上あるもの（船体）。無ければ、スキンでない部品ぜんぶ
    const pos0 = m.position.clone(), quat0 = m.quaternion.clone();
    m.position.set(0, 0, 0); m.quaternion.identity(); m.updateMatrixWorld(true);
    const all = [];
    m.traverse((o) => {
      if (!o.isMesh || !o.geometry || !o.geometry.attributes.position || o.userData.noBox) return;
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      const bb = o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld);
      all.push({ o, len: bb.max.z - bb.min.z, skinned: !!o.isSkinnedMesh });
    });
    let hull = all.filter((e) => !e.skinned && e.len >= box.size.z * 0.5);
    if (!hull.length) hull = all.filter((e) => !e.skinned);
    if (!hull.length) hull = all;
    const run = (cut) => {
      const L = new Float32Array(K + 1).fill(Infinity), Rr = new Float32Array(K + 1).fill(-Infinity);
      const put = (x, z) => { const k = Math.round((z - z0) / dz); if (k < 0 || k > K) return; if (x < L[k]) L[k] = x; if (x > Rr[k]) Rr[k] = x; };
      const seg = (ax, az, bx, bz) => { const n = Math.max(1, Math.ceil(Math.abs(bz - az) / dz * 2)); for (let i = 0; i <= n; i++) put(ax + (bx - ax) * i / n, az + (bz - az) * i / n); };
      for (const { o } of hull) {
        const p = o.geometry.attributes.position, ix = o.geometry.index, e = o.matrixWorld.elements;
        const nt = ix ? ix.count / 3 : p.count / 3;
        // 頂点の位置（艦の座標）を、必要な成分だけ計算する（三角形の数が多いので）
        const Yv = (i) => e[1] * p.getX(i) + e[5] * p.getY(i) + e[9] * p.getZ(i) + e[13];
        const Xv = (i) => e[0] * p.getX(i) + e[4] * p.getY(i) + e[8] * p.getZ(i) + e[12];
        const Zv = (i) => e[2] * p.getX(i) + e[6] * p.getY(i) + e[10] * p.getZ(i) + e[14];
        if (!cut) { const st = Math.max(1, Math.floor(p.count / 60000)); for (let i = 0; i < p.count; i += st) put(Xv(i), Zv(i)); continue; }
        for (let t = 0; t < nt; t++) {
          const i0 = ix ? ix.getX(t * 3) : t * 3, i1 = ix ? ix.getX(t * 3 + 1) : t * 3 + 1, i2 = ix ? ix.getX(t * 3 + 2) : t * 3 + 2;
          const da = Yv(i0) - yb, db = Yv(i1) - yb, dc = Yv(i2) - yb;
          if ((da > 0 && db > 0 && dc > 0) || (da < 0 && db < 0 && dc < 0)) continue;
          // 三角形と面の交わる線分
          const pts = [];
          const edge = (iP, iQ, dp, dq) => { if ((dp > 0) !== (dq > 0) && dp !== dq) { const k = dp / (dp - dq); const px = Xv(iP), pz = Zv(iP); pts.push(px + (Xv(iQ) - px) * k, pz + (Zv(iQ) - pz) * k); } };
          edge(i0, i1, da, db); edge(i1, i2, db, dc); edge(i2, i0, dc, da);
          if (pts.length >= 4) seg(pts[0], pts[1], pts[2], pts[3]);
        }
      }
      return { L, R: Rr };
    };
    let o = run(true);
    let hit = 0;
    for (let k = 0; k <= K; k++) if (o.R[k] > o.L[k]) hit++;
    if (hit < K * 0.3) o = run(false); // 面が船体を切っていない（船体より上・下）: 上から見た輪郭を使う
    m.position.copy(pos0); m.quaternion.copy(quat0); m.updateMatrixWorld(true);
    // 穴を埋め、なめらかにして、輪郭の点（右舷を後ろ→前、左舷を前→後ろ。艦の座標 x,z）にする
    const cx = box.center.x;
    const hw = (k) => (o.R[k] > o.L[k] ? [o.L[k], o.R[k]] : null);
    let first = -1, last = -1;
    for (let k = 0; k <= K; k++) if (hw(k)) { if (first < 0) first = k; last = k; }
    const pts = [];
    if (first < 0) { first = 0; last = K; }
    const span = Math.max(1, last - first);
    const at = (u) => { // u: 0（前の端 = z 最小）〜 1（後ろの端）
      const kf = first + u * span;
      let k0 = Math.floor(kf), k1 = Math.min(last, k0 + 1);
      while (k0 > first && !hw(k0)) k0--; while (k1 < last && !hw(k1)) k1++;
      const a = hw(k0) || [cx, cx], b = hw(k1) || a;
      const f = k1 > k0 ? (kf - k0) / (k1 - k0) : 0;
      return { l: a[0] + (b[0] - a[0]) * f, r: a[1] + (b[1] - a[1]) * f, z: z0 + kf * dz };
    };
    const K2 = this.WAKE_OUTLINE_N;
    const right = [], left = [];
    for (let i = 0; i < K2; i++) {
      // 端のほうを細かく（船首・船尾の丸み）
      const u = 0.5 - 0.5 * Math.cos(Math.PI * (i + 0.5) / K2);
      const q = at(u);
      // 両端は中心線へすぼめる（輪郭を閉じる）
      const e = Math.min(1, Math.min(u, 1 - u) * 30);
      const mid = (q.l + q.r) / 2;
      right.push({ x: mid + (q.r - mid) * e, z: q.z });
      left.push({ x: mid + (q.l - mid) * e, z: q.z });
    }
    for (let i = 0; i < K2; i++) pts.push(right[i]);
    for (let i = K2 - 1; i >= 0; i--) pts.push(left[i]);
    const wl = { pts, yb, beam: Math.max(...right.map((p, i) => p.x - left[i].x)) };
    this._wlCache = { mesh: m, n: key, yb, wl };
    return wl;
  },

  _updateBoundary(ship) {
    const NS = this.WAKE_SOURCES;
    const g = this._boundary, W = this._wake;
    if (!g || !W) return;
    const warping = typeof Navigation !== 'undefined' && Navigation.isWarping && Navigation.isWarping();
    g.visible = !!ship.gravityDrive && !!ship.mesh && !warping;
    if (!g.visible) { W.samples.length = 0; W.lastEmit = null; return; }
    const dt = this._dtLast || 0.016;
    const q = ship.boundaryQuat || ship.quaternion;
    const qb = new THREE.Quaternion(q.x, q.y, q.z, q.w), qInv = qb.clone().invert();
    const off = rotateVecByQuat({ x: 0, y: ship.boundaryHeight || 0, z: 0 }, q);
    g.position.set(ship.position.x + off.x, ship.position.y + off.y, ship.position.z + off.z);
    g.quaternion.copy(qb);
    const box = this.shipBox(ship);
    const L = Math.max(2, box.size.z);
    const wl = this._waterline(ship);
    const shipQ = new THREE.Quaternion(ship.quaternion.x, ship.quaternion.y, ship.quaternion.z, ship.quaternion.w);
    const tmp = new THREE.Vector3();
    const outline = wl.pts.map((p) => { tmp.set(p.x, wl.yb, p.z).applyQuaternion(shipQ).applyQuaternion(qInv); return { x: tmp.x, z: tmp.z }; });
    const rv = typeof ShipController !== 'undefined' && ShipController.relVelocity ? ShipController.relVelocity(ship) : ship.velocity;
    const v3 = new THREE.Vector3(rv.x, rv.y, rv.z);
    const vl = v3.clone().applyQuaternion(qInv);
    const vp = Math.hypot(vl.x, vl.z);
    const str = 1 - Math.exp(-vp / (0.15 * L));
    const dirL = vp > 1e-3 ? { x: vl.x / vp, z: vl.z / vp } : (W.dirL || { x: 0, z: -1 });
    W.dirL = dirL;
    const dirW = new THREE.Vector3(dirL.x, 0, dirL.z).applyQuaternion(qb);
    // 進む向きから見た船体の幅（右・左の端）
    let latR = 0, latL = 0;
    for (const p of outline) { const lat = p.x * -dirL.z + p.z * dirL.x; if (lat > latR) latR = lat; if (-lat > latL) latL = -lat; }
    // --- 跡を進める（元と同じ）---
    const ds = (L * this.WAKE_LEN) / this.WAKE_N;
    const move = v3.clone().multiplyScalar(-dt);
    const smax = L * this.WAKE_LEN;
    for (const sm of W.samples) { sm.rel.add(move); sm.s += vp * dt; sm.t += dt; }
    W.samples = W.samples.filter((sm) => sm.s < smax && sm.t < this.WAKE_LIFE);
    if (W.lastEmit) W.lastEmit.add(move);
    if (vp > 0.02 * L) {
      if (!W.lastEmit) W.lastEmit = new THREE.Vector3();
      let gap = W.lastEmit.length();
      if (gap >= ds) {
        const back = W.lastEmit.clone().normalize();
        let n = Math.floor(gap / ds);
        if (n > this.WAKE_N) { n = this.WAKE_N; gap = n * ds; }
        const add = [];
        for (let j = 1; j <= n; j++) { const d = gap - j * ds; add.push({ rel: back.clone().multiplyScalar(d), dir: dirW.clone(), s: d, t: 0, str, latR, latL }); }
        add.reverse();
        W.samples = add.concat(W.samples).slice(0, this.WAKE_N);
        W.lastEmit = W.samples[0].rel.clone();
      }
    } else if (!W.samples.length) W.lastEmit = null;

    // --- 波の出どころ: 喫水線を NS 区間に分け、区間ごとに「進む向きに向いた面の長さ」= 押しのける強さ ---
    const n = outline.length;
    let cxm = 0, czm = 0;
    for (const p of outline) { cxm += p.x; czm += p.z; }
    cxm /= n; czm /= n;
    const src = W.kmat.uniforms.uSrc.value;
    // 重いとき（描画が 1/40 秒より遅い状態が 3 秒続いたら）は、出どころの数を 48 → 32 → 16 に減らす
    if (dt > 1 / 40) W.slowT += dt; else W.slowT = Math.max(0, W.slowT - dt * 0.5);
    if (W.slowT > 3 && W.ns > 16) { W.ns = W.ns > 32 ? 32 : 16; W.slowT = 0; }
    const NSu = W.ns;
    W.kmat.uniforms.uNS.value = NSu;
    const per = n / NSu;
    let tot = 0;
    for (let j = 0; j < NS; j++) {
      if (j >= NSu) { src[j].set(0, 0, 0); continue; }
      let sx = 0, sz = 0, sw = 0, cnt = 0;
      for (let i = Math.floor(j * per); i < Math.floor((j + 1) * per); i++) {
        const p = outline[i], pb = outline[(i + 1) % n];
        const tx = pb.x - p.x, tz = pb.z - p.z, seg = Math.hypot(tx, tz);
        if (seg < 1e-9) continue;
        let ox = tz / seg, oz = -tx / seg; // 外向きの法線
        const mx = (p.x + pb.x) / 2, mz = (p.z + pb.z) / 2;
        if (ox * (mx - cxm) + oz * (mz - czm) < 0) { ox = -ox; oz = -oz; }
        sw += (ox * dirL.x + oz * dirL.z) * seg; // 進む向きに向いた面は +（押す）、後ろ向きは −（引く）
        sx += mx; sz += mz; cnt++;
      }
      if (!cnt) { src[j].set(0, 0, 0); continue; }
      sx /= cnt; sz /= cnt;
      src[j].set(sx * dirL.x + sz * dirL.z, sx * -dirL.z + sz * dirL.x, sw); // 前へ・右へ・強さ
      tot += Math.abs(sw);
    }
    // 速さ → 基本の波長 λ0 = 2πU²/g
    //   境界面の「重力」は地球の水面と同じ 9.81 m/s²。宇宙では秒速数百 m 以上で進むので、そのままでは波長が数十 km になり
    //   波が見えなくなる。見た目のため、波長は WAKE_FR_MAX（フルード数）の速さのところで頭打ちにする
    //   （遅い船の横波が目立つ・速くなるほど扇が細く見える効果は、そこまでは式どおり出る）
    const k0 = this.WAKE_G / Math.max(1e-3, vp * vp);
    W.kmat.uniforms.uK0.value = Math.min(Math.max(k0, 1 / (this.WAKE_FR_MAX * this.WAKE_FR_MAX * L)), 200 / L); // 遅い（波長が船体のごく一部）ときも頭打ち
    W.kmat.uniforms.uDraft.value = Math.max(0.02 * L, wl.draft || 0.06 * L);
    W.kmat.uniforms.uL.value = L;
    { let per0 = 0; for (let i = 0; i < n; i++) { const p = outline[i], pb = outline[(i + 1) % n]; per0 += Math.hypot(pb.x - p.x, pb.z - p.z); } W.kmat.uniforms.uSeg.value = per0 / NSu; }
    // 振れ幅: 押しのける量 × 速さの効き。波の傾きが本物の船の引き波（1/10 前後）になるよう合わせる
    // 速い（波長が長い）ほど、式の振れ幅は √(波長) で大きくなる。波の高さ（明るさ）がフルード数 0.4 のときと
    //   同じくらいになるよう、それより速いときは割り戻す（白く飛ばないように）
    const kL = W.kmat.uniforms.uK0.value * L;
    W.kmat.uniforms.uAmp.value = 0.15 * Math.sqrt((2 * wl.beam) / Math.max(1e-3, tot)) * 2.2 * Math.min(1, Math.sqrt(kL / 6.25)); // 押しのける量（船体の長さに比例）に比例。横滑りで押しのける量が増えたぶんは平方根で効かせる（白く飛ばないように）
    // 光の向き
    let lightL = new THREE.Vector3(0.4, 0.8, -0.4).normalize();
    if (typeof SolarSystem !== 'undefined' && typeof Navigation !== 'undefined' && Navigation.frame && SolarSystem.byId && SolarSystem.byId.sun) {
      const u = Navigation.shipUniverse(), star = SolarSystem.byId.sun;
      const d = Astro.mat3MulVec(Navigation.frame.rotT, { x: star.pos.x - u.x, y: star.pos.y - u.y, z: star.pos.z - u.z });
      const l = new THREE.Vector3(d.x, d.y, d.z).normalize().applyQuaternion(qInv);
      l.y = Math.max(0.35, Math.abs(l.y)); lightL = l.normalize();
    }
    // シェーダーの光の向きは（右・上・後ろ）の順
    W.kmat.uniforms.uLight.value.set(lightL.x * -dirL.z + lightL.z * dirL.x, lightL.y, -(lightL.x * dirL.x + lightL.z * dirL.z)).normalize();
    // --- 跡の点（今の艦の位置を先頭に）---
    const pts = [{ x: 0, z: 0, dx: dirL.x, dz: dirL.z, s: 0, f: str, latR, latL }];
    for (const sm of W.samples) {
      tmp.copy(sm.rel).applyQuaternion(qInv);
      const px = tmp.x, pz = tmp.z;
      tmp.copy(sm.dir).applyQuaternion(qInv);
      const dl = Math.hypot(tmp.x, tmp.z) || 1;
      const fade = sm.str * Math.pow(Math.max(0, 1 - sm.s / smax), 1.3) * Math.max(0, 1 - sm.t / this.WAKE_LIFE);
      pts.push({ x: px, z: pz, dx: tmp.x / dl, dz: tmp.z / dl, s: sm.s, f: fade, latR: sm.latR, latL: sm.latL });
    }
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      if (a.dx * b.dx + a.dz * b.dz < 0.75 || Math.hypot(a.x - b.x, a.z - b.z) > ds * 3.5) { a.cut = true; b.cut = true; }
    }
    for (const p of pts) if (p.cut) p.f = 0;
    // --- ケルビン波の面: 跡に沿って、尖り線の少し外までの幅 ---
    {
      const N = W.N, A = this.WAKE_ACROSS_K;
      const pos = W.sheet.geometry.attributes.position, aK = W.sheet.geometry.attributes.aK;
      const TAN = Math.tan(19.47 * Math.PI / 180) * 1.25;
      let vi = 0;
      for (let i = 0; i < N; i++) {
        const p = pts[Math.min(i, pts.length - 1)], dead = i >= pts.length;
        const nx = -p.dz, nz = p.dx;
        const back = p.s; // 艦の中心から後ろへの距離
        const grow = i === 0 ? 0 : TAN * (back + L * 0.6); // 先頭の行は艦首の少し前で、船体の幅まで細める
        const wR = latR + grow + L * 0.05, wL = latL + grow + L * 0.05;
        // 艦の前の端より少し前から始める（船体の横で立ち上がる波）
        const ahead = i === 0 ? L * 0.55 : 0;
        for (let a = 0; a < A; a++) {
          const u = (a / (A - 1)) * 2 - 1;
          const lat = u < 0 ? u * wL : u * wR;
          pos.setXYZ(vi, p.x + p.dx * ahead + nx * lat, 0, p.z + p.dz * ahead + nz * lat);
          aK.setXYZ(vi, back - ahead, lat, dead ? 0 : p.f);
          vi++;
        }
      }
      pos.needsUpdate = true; aK.needsUpdate = true;
    }
    // --- 真後ろの泡の筋: 進む向きから見た船体の幅で始まり、ゆっくり広がる（乱流の跡）---
    {
      const N = W.N, A = 5;
      const pos = W.ribbons.geometry.attributes.position, aI = W.ribbons.geometry.attributes.aI, aU = W.ribbons.geometry.attributes.aU;
      let vi = 0;
      for (let i = 0; i < N; i++) {
        const p = pts[Math.min(i, pts.length - 1)], dead = i >= pts.length;
        const nx = -p.dz, nz = p.dx;
        const c = (p.latR - p.latL) * 0.5;
        const hw = (p.latR + p.latL) * 0.42 + 0.05 * p.s; // 広がりは約3°
        const rise = Math.min(1, p.s / (L * 0.3));
        const f = dead ? 0 : p.f * rise * Math.exp(-p.s / (L * 2.5));
        for (let a = 0; a < A; a++) {
          const u = (a / (A - 1)) * 2 - 1;
          pos.setXYZ(vi, p.x + nx * (c + u * hw), 0.01 * L, p.z + nz * (c + u * hw));
          aI.setX(vi, f * 0.35);
          aU.setXYZ(vi, u, p.s / L, 1);
          vi++;
        }
      }
      pos.needsUpdate = true; aI.needsUpdate = true; aU.needsUpdate = true;
    }
    // --- 喫水線に沿う白波（元と同じ）---
    {
      const ampH = L * 0.03;
      const lp = W.line.geometry.attributes.position, li = W.line.geometry.attributes.aI, lu = W.line.geometry.attributes.aU;
      const M = W.M;
      const w = L * 0.009;
      let k = 0;
      for (let i = 0; i < M; i++) {
        const p = outline[i % n], pa = outline[(i + n - 1) % n], pb = outline[(i + 1) % n];
        let tx = pb.x - pa.x, tz = pb.z - pa.z;
        const tlen = Math.hypot(tx, tz) || 1; tx /= tlen; tz /= tlen;
        let ox = tz, oz = -tx;
        if (ox * (p.x - cxm) + oz * (p.z - czm) < 0) { ox = -ox; oz = -oz; }
        const facing = ox * dirL.x + oz * dirL.z;
        const pile = 0.25 + str * (0.55 + 0.9 * Math.max(0, facing) - 0.3 * Math.max(0, -facing));
        const h = ampH * 0.9 * str * Math.max(0, 0.25 + facing);
        for (let a = 0; a < 3; a++) {
          const u = a - 1;
          lp.setXYZ(k, p.x + ox * w * (u + 0.6), a === 1 ? h : 0, p.z + oz * w * (u + 0.6));
          li.setX(k, pile * (a === 1 ? 1 : 0) * 0.5);
          lu.setXYZ(k, u * 0.9, i * 0.37, 2);
          k++;
        }
      }
      lp.needsUpdate = true; li.needsUpdate = true; lu.needsUpdate = true;
    }
    W.mat.uniforms.uTime.value = this._time;
  },


  _plumeRoot: null,
  _plumes: new Map(),   // スラスターID → { plume, thruster }
  _plumeThrusters: null,
  _time: 0,

  // 艦のスラスター構成が変わったら炎を作り直す
  _syncPlumes(ship) {
    if (this._plumeThrusters === ship.thrusters) return;
    this._plumeThrusters = ship.thrusters;
    for (const { plume } of this._plumes.values()) {
      this._plumeRoot.remove(plume.object);
      plume.dispose();
    }
    this._plumes.clear();
    if (typeof EnginePlumes === 'undefined') return;
    const fx = ship.fxScale || 1;
    let mainCount = 0;
    for (const t of ship.thrusters) if (t.kind === 'main') mainCount++;
    // v89: 姿勢スラスター・逆噴射は、粒を飛ばす代わりに、少し赤みのある白の細い噴煙（EnginePlumes.createJet）で描く
    const sizeFx = Math.pow(fx, 0.85);
    const rcsW = (fx > 1 ? sizeFx * 0.7 : 1) * this.LEGACY_SIZE_TO_M * 1.1;
    for (const t of ship.thrusters) {
      if (t.kind === 'main' || t.kind === 'gyro' || t.kind === 'field' || !EnginePlumes.createJet) continue;
      const jet = EnginePlumes.createJet();
      const isRetro = String(t.id).startsWith('retro');
      const w = isRetro ? (t.nozzleDiameter > 0 ? t.nozzleDiameter * 0.55 : rcsW * 1.6) : rcsW;
      const len = (isRetro ? 4.5 : 2.6) * fx * (isRetro && t.plumeScale > 0 ? t.plumeScale : 1);
      const dir = vecNormalize(t.direction);
      jet.object.position.set(t.position.x, t.position.y, t.position.z);
      jet.object.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(dir.x, dir.y, dir.z));
      jet.object.scale.set(w, w, len);
      this._plumeRoot.add(jet.object);
      this._plumes.set(t.id, { plume: jet, thruster: t });
    }
    for (const t of ship.thrusters) {
      if (t.kind !== 'main') continue; // v85: 逆噴射は姿勢スラスターと同じ噴射で描く
      const plume = EnginePlumes.create(t.engineType, { twist: t.twist });
      // ノズルの直径（艦種プリセットは自作の艦の自動の直径と同じ決め方）
      const dia = t.nozzleDiameter > 0 ? t.nozzleDiameter : 0.9 * Math.pow(fx, 0.85) / Math.sqrt(Math.max(1, mainCount));
      const dir = vecNormalize(t.direction);
      plume.object.position.set(t.position.x, t.position.y, t.position.z);
      plume.object.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(dir.x, dir.y, dir.z));
      plume.object.scale.setScalar(dia);
      this._plumeRoot.add(plume.object);
      this._plumes.set(t.id, { plume, thruster: t });
    }
  },

  _createPool(maxCount, { color, baseSize }) {
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(maxCount * 3);
    const sizes = new Float32Array(maxCount);
    const alphas = new Float32Array(maxCount);

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('psize', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('alpha', new THREE.BufferAttribute(alphas, 1));

    // per-particleサイズ・アルファをGLSLで反映するシェーダーマテリアル
    // （ship_simulator v98のpsize属性パターンを踏襲）
    const material = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(color) },
        uBaseSize: { value: baseSize },
        // 距離1のところで1mが何ピクセルになるか（update() で画面に合わせる）
        uPxPerUnit: { value: this._pxPerUnit },
      },
      vertexShader: `
        uniform float uPxPerUnit;
        attribute float psize;
        attribute float alpha;
        varying float vAlpha;
        void main() {
          vAlpha = alpha;
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = psize * (uPxPerUnit / -mvPosition.z);
          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          vec2 uv = gl_PointCoord - vec2(0.5);
          float d = length(uv);
          if (d > 0.5) discard;
          float edge = smoothstep(0.5, 0.15, d);
          gl_FragColor = vec4(uColor * 1.6, min(1.0, vAlpha * edge * 1.6)); // v85: 濃く明るく
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false; // 艦から離れた噴射粒子が消えないように

    // CPU側の寿命管理用配列（ring-buffer）
    const particles = new Array(maxCount);
    for (let i = 0; i < maxCount; i++) {
      particles[i] = {
        active: false,
        x: 0, y: 0, z: 0,
        vx: 0, vy: 0, vz: 0,
        life: 0, maxLife: 0,
        size: baseSize,
      };
    }

    return {
      points,
      geometry,
      material,
      particles,
      cursor: 0, // 次に上書きするインデックス（ring-buffer）
      maxCount,
    };
  },

  // -----------------------------------------------------------
  // 毎フレーム呼び出し
  // -----------------------------------------------------------
  update(dt, camera, renderer) {
    const ship = State.ship;
    if (!ship) return;

    // v84: 粒子の大きさ（m）を画面のピクセルに直す係数 = 描画の高さ / (2 tan(視野角/2))
    if (camera && renderer && camera.isPerspectiveCamera) {
      const h = renderer.domElement.height || window.innerHeight;
      this._pxPerUnit = h / (2 * Math.tan((camera.fov * Math.PI) / 360));
      this._mainPool.material.uniforms.uPxPerUnit.value = this._pxPerUnit;
      this._rcsPool.material.uniforms.uPxPerUnit.value = this._pxPerUnit;
    }

    // 粒子は艦のローカル座標なので、描画オブジェクトを艦の位置・姿勢に置く
    for (const pool of [this._mainPool, this._rcsPool]) {
      pool.points.position.set(ship.position.x, ship.position.y, ship.position.z);
      pool.points.quaternion.set(ship.quaternion.x, ship.quaternion.y, ship.quaternion.z, ship.quaternion.w);
    }

    this._time += dt;
    this._dtLast = dt;
    this._syncPlumes(ship);
    this._updateBoundary(ship);
    this._plumeRoot.position.set(ship.position.x, ship.position.y, ship.position.z);
    this._plumeRoot.quaternion.set(ship.quaternion.x, ship.quaternion.y, ship.quaternion.z, ship.quaternion.w);
    const ratios = ship.fxOutputRatios || ship.thrusterOutputRatios;
    for (const [id, { plume }] of this._plumes) plume.update(ratios[id] ?? 0, this._time);

    this._spawnThrustFx(ship, dt);

    this._stepPool(this._mainPool, dt);
    this._stepPool(this._rcsPool, dt);

    this._uploadPool(this._mainPool);
    this._uploadPool(this._rcsPool);
  },

  // -----------------------------------------------------------
  // ship.thrusters を直接ループしてパーティクルを生成する。
  // 各スラスターのposition/directionをそのままワールド変換して
  // 使うため、艦種プリセット側のスラスター配置を変えれば
  // このファイルを一切触らずにエフェクトも追従する。
  // -----------------------------------------------------------
  _spawnThrustFx(ship, dt) {
    // v78: 自作の艦は大きさに応じて噴射の長さ・太さを拡大する（ロケット級は1）
    const fx = ship.fxScale || 1;
    // v81: 主エンジンが4基以上あるときは1基あたりの粒子を減らし、全基の噴射が
    // 粒子の容量（MAX_MAIN_PARTICLES）に収まるようにする（減らさないと
    // 古い粒子から上書きされ、どの噴射も短く途切れて見える）
    let mainCount = 0, retroCount = 0;
    for (const t of ship.thrusters) {
      if (t.kind === 'main') mainCount++;
      else if (t.nozzleDiameter > 0) retroCount++;
    }
    const mainDensity = Math.min(1, 3 / Math.max(1, mainCount));
    const retroDensity = Math.min(1, 3 / Math.max(1, retroCount));
    const L = this.LEGACY_SIZE_TO_M;
    // v83: 粒子の大きさ（噴射の太さ）。大きな艦では艦の大きさほどには太くせず、
    // 主エンジンが複数あるときは1基あたりを細くする（ロケット級1基は従来どおり）
    const sizeFx = Math.pow(fx, 0.85);
    const mainSizeFx = sizeFx / Math.sqrt(Math.max(1, mainCount));
    const rcsSizeFx = fx > 1 ? sizeFx * 0.7 : 1;
    for (const t of ship.thrusters) {
      // v85: soft-glow で速度が頭打ちのときは見た目だけの出力（04-flight-physics.js _softGlowFx）
      const ratio = (ship.fxOutputRatios || ship.thrusterOutputRatios)[t.id] ?? 0;
      if (ratio <= 0.01 || t.kind === 'gyro' || t.kind === 'field') continue; // v87: 境界面の並進（field）も噴射なし
      // v85: 炎の形（27-engine-plumes.js）で描くエンジンは粒子を出さない
      if (this._plumes.has(t.id)) continue;

      const isMain = t.kind === 'main';
      // v84: ノズルの直径を持つもの（自作の艦の主エンジン・逆噴射）は、エンジンの噴射
      // として描き、太さ・長さを直径から決める
      // v85: 逆噴射は姿勢スラスターと同じ見た目（ノズルの直径は使わない）
      const dia = isMain && t.nozzleDiameter > 0 ? t.nozzleDiameter : 0;
      const isEngine = isMain || dia > 0;
      const isRetroEngine = !isMain && dia > 0;
      const pool = isEngine ? this._mainPool : this._rcsPool;
      const lenFx = fx * (t.plumeScale > 0 ? t.plumeScale : 1);

      // v83: 艦のローカル座標（ノズルの位置・噴射の向きをそのまま使う）
      const nozzle = t.position;
      const dir = vecNormalize(t.direction);
      // v84: 噴射口の円の中に散らして出す（ノズルの直径ぶんの太さで出る）
      let u1 = null, u2 = null;
      if (dia > 0) {
        u1 = vecNormalize(Math.abs(dir.y) < 0.9 ? vecCross(dir, { x: 0, y: 1, z: 0 }) : vecCross(dir, { x: 1, y: 0, z: 0 }));
        u2 = vecCross(dir, u1);
      }

      // 出力比に応じてスポーン数を可変（多いほど濃い噴射に見える）
      // v85: 姿勢スラスターは、1フレームに進む距離が粒の大きさより長くても粒が
      // とぎれとぎれ（点の列）に見えないよう、間が空かない数だけ出す
      const rcsGapFill = Math.min(16, Math.ceil((8 * fx * dt) / Math.max(1e-3, 0.5 * rcsSizeFx * L)));
      const spawnCount = isMain
        ? Math.round(ratio * 14 * mainDensity)
        : isRetroEngine ? Math.round(ratio * 10 * retroDensity) : Math.max(Math.round(ratio * 6), Math.round(rcsGapFill * Math.min(1, ratio * 3)));

      for (let i = 0; i < spawnCount; i++) {
        const p = this._acquireParticle(pool);
        if (!p) break;

        const spread = isEngine ? 0.35 : 0.5;  // 速度に掛けるので大きさの倍率は不要
        const jitterX = (Math.random() - 0.5) * spread;
        const jitterY = (Math.random() - 0.5) * spread;
        const jitterZ = (Math.random() - 0.5) * spread;

        p.active = true;
        p.x = nozzle.x;
        p.y = nozzle.y;
        p.z = nozzle.z;
        if (dia > 0) {
          const a = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * dia * 0.3;
          const ca = Math.cos(a) * rr, sa = Math.sin(a) * rr;
          p.x += u1.x * ca + u2.x * sa;
          p.y += u1.y * ca + u2.y * sa;
          p.z += u1.z * ca + u2.z * sa;
        }

        const baseSpeed = isEngine
          ? (12 + Math.random() * 8 + ratio * 10) * (isRetroEngine ? 0.6 : 1) * (dia > 0 ? lenFx : fx)
          : (6 + Math.random() * 4) * fx;

        p.vx = dir.x * baseSpeed + jitterX * baseSpeed * 0.3;
        p.vy = dir.y * baseSpeed + jitterY * baseSpeed * 0.3;
        p.vz = dir.z * baseSpeed + jitterZ * baseSpeed * 0.3;

        p.maxLife = isEngine
          ? 0.5 + Math.random() * 0.4
          : 0.2 + Math.random() * 0.15;
        p.life = p.maxLife;
        // v83: このフレームの間（0〜dt）に均等に出たことにする。直後の _stepPool で
        // dt 進むので、ノズルから「出てからの時間 × 速度」の位置に並び、
        // フレームレートが低いときや大きな艦（噴射が速い）でも粒のかたまりに分かれない
        const back = dt * (1 - Math.random());
        p.x -= p.vx * back;
        p.y -= p.vy * back;
        p.z -= p.vz * back;
        // v84: 大きさは m。ノズルの直径があれば、全開で直径の約1.3倍の太さ
        p.size = dia > 0
          ? dia * (0.8 + ratio * 0.5) * (0.7 + Math.random() * 0.6)
          : isMain
            ? (2.2 + ratio * 2.4) * (0.7 + Math.random() * 0.6) * mainSizeFx * L
            : (1.0 + Math.random() * 0.6) * rcsSizeFx * L;
      }
    }
  },

  // -----------------------------------------------------------
  // ring-bufferから次のスロットを取得（既存粒子は寿命を問わず上書き。
  // ship_simulatorのMAX_WAKE_PARTICLESパターンと同様、容量超過時は
  // 古い粒子から強制的に再利用される）
  // -----------------------------------------------------------
  _acquireParticle(pool) {
    const idx = pool.cursor;
    pool.cursor = (pool.cursor + 1) % pool.maxCount;
    return pool.particles[idx];
  },

  // -----------------------------------------------------------
  // CPU側の寿命・位置更新
  // -----------------------------------------------------------
  _stepPool(pool, dt) {
    for (let i = 0; i < pool.maxCount; i++) {
      const p = pool.particles[i];
      if (!p.active) continue;

      p.life -= dt;
      if (p.life <= 0) {
        p.active = false;
        continue;
      }

      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;

      // 減速（噴射ガスの拡散による見た目の減衰、抵抗ゼロの艦体physicsとは無関係）
      p.vx *= 0.96;
      p.vy *= 0.96;
      p.vz *= 0.96;
    }
  },

  // -----------------------------------------------------------
  // GPU属性へ一括転送
  // -----------------------------------------------------------
  _uploadPool(pool) {
    const posAttr = pool.geometry.getAttribute('position');
    const sizeAttr = pool.geometry.getAttribute('psize');
    const alphaAttr = pool.geometry.getAttribute('alpha');

    for (let i = 0; i < pool.maxCount; i++) {
      const p = pool.particles[i];
      if (!p.active) {
        alphaAttr.array[i] = 0;
        continue;
      }

      posAttr.array[i * 3 + 0] = p.x;
      posAttr.array[i * 3 + 1] = p.y;
      posAttr.array[i * 3 + 2] = p.z;
      sizeAttr.array[i] = p.size;

      const lifeRatio = p.life / p.maxLife;
      alphaAttr.array[i] = lifeRatio; // フェードアウト
    }

    posAttr.needsUpdate = true;
    sizeAttr.needsUpdate = true;
    alphaAttr.needsUpdate = true;
  },
};
