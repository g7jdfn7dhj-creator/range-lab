/* Range Lab v47 — Advanced Rendering Module
   1. Procedural modelling (seeded RNG buildings, facade modules, rocks, range props)
   2. Displacement (quality-scaled terrain tessellation, dynamic shell crater deformation, brick/stone relief)
   3. GPU instancing (InstancedMesh batches for rocks, facade modules, props, procedural city, casings/debris)
   4. PBR materials (procedural albedo/normal/roughness/metalness/AO maps + MeshPhysical glass)
   5. Image-based lighting (CC0 1k equirect HDR via RGBELoader + PMREM + sun alignment)
   6. Slope mask (terrain grass/dirt/rock/gravel + triplanar on steep slopes + road shoulders)
   7. Volumetric light (screen-space sun god rays + volumetric dust/explosion scatter + 3D light shafts)
   8. Raymarching (3D volumetric clouds in sky shader + raymarched explosion fireball/smoke volumes)
*/
(function(){
  "use strict";

  const TIERS = {
    low: {
      label: "Низкое",
      terrainN: 136,
      triplanar: 0,
      cloudSteps: 0,
      volLight: 0,
      volSamples: 0,
      volDust: 0,
      raymarchExp: 0,
      physGlass: false,
      transGlass: false,
      grassScale: 0.30,
      dispScale: 0,
      rockCount: 120,
      propCount: 16,
      envInt: 0.55,
      tech: "процед. модели, баз. displacement, GPU-инстансинг, баз. PBR, IBL (HDR), маска склонов"
    },
    medium: {
      label: "Среднее",
      terrainN: 196,
      triplanar: 0.5,
      cloudSteps: 0,
      volLight: 0.55,
      volSamples: 22,
      volDust: 0.45,
      raymarchExp: 0,
      physGlass: false,
      transGlass: false,
      grassScale: 0.65,
      dispScale: 0.03,
      rockCount: 280,
      propCount: 32,
      envInt: 0.85,
      tech: "процед. модели, displacement+воронки, GPU-инстансинг, PBR (rough/AO), IBL (HDR), маска склонов, объёмный свет (лучи)"
    },
    high: {
      label: "Высокое",
      terrainN: 264,
      triplanar: 1.0,
      cloudSteps: 16,
      volLight: 0.82,
      volSamples: 38,
      volDust: 0.8,
      raymarchExp: 1,
      physGlass: true,
      transGlass: false,
      grassScale: 1.0,
      dispScale: 0.06,
      rockCount: 480,
      propCount: 48,
      envInt: 1.15,
      tech: "процед. модели, displacement (рельеф+воронки+кладка), GPU-инстансинг, полный PBR+Physical стекло, IBL (HDR), маска склонов+triplanar, объёмный свет+пыль, реймарчинг (облака 16ш + взрывы)"
    },
    ultra: {
      label: "Ультра",
      terrainN: 340,
      triplanar: 1.0,
      cloudSteps: 32,
      volLight: 1.05,
      volSamples: 56,
      volDust: 1.0,
      raymarchExp: 2,
      physGlass: true,
      transGlass: true,
      grassScale: 1.0,
      dispScale: 0.09,
      rockCount: 720,
      propCount: 64,
      envInt: 1.35,
      tech: "все 8 техник на макс.: процед. модели, displacement (340²+воронки+кладка), GPU-инстансинг, полный PBR+Physical стекло, IBL (HDR PMREM), маска склонов+triplanar, объёмный свет (56 семплов+пыль), реймарчинг (облака 32ш + объёмные взрывы)"
    }
  };

  /* Deterministic seeded PRNG (Mulberry32) */
  function mulberry32(seed){
    let a = seed >>> 0;
    return function(){
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* Shared crater array so wH(x,z) and collisions stay 100% consistent with displaced vertices */
  window.V47_CRATERS = window.V47_CRATERS || [];
  window.v47CraterDelta = function(x, z){
    const arr = window.V47_CRATERS;
    if (!arr || !arr.length) return 0;
    let dy = 0;
    for (let i = 0; i < arr.length; i++){
      const c = arr[i];
      const dx = x - c.x, dz = z - c.z;
      const d2 = dx * dx + dz * dz;
      const rRim = c.r * 1.45;
      if (d2 >= rRim * rRim) continue;
      const d = Math.sqrt(d2) / c.r;
      if (d < 1.0){
        const k = 1.0 - d * d;
        dy -= c.depth * k * k;
      } else {
        const t = (d - 1.0) / 0.45;
        const rim = Math.sin(t * Math.PI);
        dy += c.depth * 0.24 * rim * rim;
      }
    }
    return dy;
  };

  const V47 = {
    TIERS,
    rng: mulberry32,
    ctx: null,
    q: "high",
    hdrEnv: null,
    hdrLoading: false,
    pbr: {},
    glassMats: [],
    dispMats: [],
    rockMeshes: [],
    propMeshes: [],
    shaftGroup: null,
    volPass: null,
    bursts: [],
    rmPool: [],
    rmActive: [],
    instStats: { rocks: 0, props: 0, cityModules: 0, decorModules: 0, craters: 0 },
    _lastTerrainN: 0,
    _v3: null
  };

  /* ---------- 4. PBR Procedural Map Generator (albedo/normal/roughness/metalness/AO/displacement) ---------- */
  function makeCanvas(w, h){
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    return c;
  }

  function canvasTex(c, isSRGB, repX, repY){
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    if (repX) t.repeat.set(repX, repY || repX);
    if (isSRGB && THREE.SRGBColorSpace) t.colorSpace = THREE.SRGBColorSpace;
    t.channel = 0; // ensures aoMap works on uv0 in Three r170 without duplicating uv1
    t.needsUpdate = true;
    return t;
  }

  function heightToNormal(heightData, w, h, strength){
    const c = makeCanvas(w, h), ctx = c.getContext("2d");
    const img = ctx.createImageData(w, h), d = img.data;
    const at = (x, y) => heightData[((y + h) % h) * w + ((x + w) % w)];
    for (let y = 0; y < h; y++){
      for (let x = 0; x < w; x++){
        const l = at(x - 1, y), r = at(x + 1, y), u = at(x, y - 1), dn = at(x, y + 1);
        let nx = (l - r) * strength, ny = (u - dn) * strength, nz = 1.0;
        const inv = 1 / Math.hypot(nx, ny, nz);
        const i = (y * w + x) * 4;
        d[i] = Math.round((nx * inv * 0.5 + 0.5) * 255);
        d[i + 1] = Math.round((ny * inv * 0.5 + 0.5) * 255);
        d[i + 2] = Math.round((nz * inv * 0.5 + 0.5) * 255);
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvasTex(c, false);
  }

  function buildPBRSet(kind){
    if (V47.pbr[kind]) return V47.pbr[kind];
    const S = 256, rng = mulberry32(kind.split("").reduce((a, ch) => a * 31 + ch.charCodeAt(0), 1337));
    const hData = new Float32Array(S * S);
    const cRough = makeCanvas(S, S), gR = cRough.getContext("2d");
    const cMetal = makeCanvas(S, S), gM = cMetal.getContext("2d");
    const cAO = makeCanvas(S, S), gAO = cAO.getContext("2d");
    const cDisp = makeCanvas(S, S), gD = cDisp.getContext("2d");

    if (kind === "armor"){
      // Painted steel with edge wear, scratches, weld marks, subtle rust pits
      gR.fillStyle = "rgb(142,142,142)"; gR.fillRect(0, 0, S, S);
      gM.fillStyle = "rgb(65,65,65)"; gM.fillRect(0, 0, S, S);
      gAO.fillStyle = "rgb(236,236,236)"; gAO.fillRect(0, 0, S, S);
      // Rolled steel grain + pits
      for (let i = 0; i < 1200; i++){
        const x = rng() * S, y = rng() * S, r = 1 + rng() * 6;
        const v = Math.floor(115 + rng() * 70);
        gR.fillStyle = `rgba(${v},${v},${v},0.16)`;
        gR.beginPath(); gR.arc(x, y, r, 0, 6.283); gR.fill();
        if (rng() < 0.25){
          gAO.fillStyle = "rgba(140,140,140,0.18)";
          gAO.beginPath(); gAO.arc(x, y, r * 0.7, 0, 6.283); gAO.fill();
        }
      }
      // Bare-metal scratches & chipped edges (low roughness, high metalness)
      for (let i = 0; i < 90; i++){
        const x = rng() * S, y = rng() * S, ang = rng() * 6.283, len = 8 + rng() * 34;
        const x2 = x + Math.cos(ang) * len, y2 = y + Math.sin(ang) * len;
        gR.strokeStyle = "rgba(42,42,42,0.55)"; gR.lineWidth = 0.8 + rng() * 1.4;
        gR.beginPath(); gR.moveTo(x, y); gR.lineTo(x2, y2); gR.stroke();
        gM.strokeStyle = "rgba(235,235,235,0.72)"; gM.lineWidth = 0.9 + rng() * 1.5;
        gM.beginPath(); gM.moveTo(x, y); gM.lineTo(x2, y2); gM.stroke();
      }
      // Panel seam AO
      gAO.strokeStyle = "rgba(85,85,85,0.45)"; gAO.lineWidth = 2;
      gAO.strokeRect(4, 4, S - 8, S - 8);
      const rImg = gR.getImageData(0, 0, S, S).data;
      for (let i = 0; i < S * S; i++) hData[i] = rImg[i * 4] / 255;
    } else if (kind === "stone" || kind === "brick"){
      // Coursed stone / brick relief for high/ultra displacement + AO + roughness
      const rows = kind === "brick" ? 12 : 8, cols = kind === "brick" ? 6 : 4;
      const rh = S / rows, cw = S / cols;
      gD.fillStyle = "rgb(45,45,45)"; gD.fillRect(0, 0, S, S);
      gAO.fillStyle = "rgb(95,95,95)"; gAO.fillRect(0, 0, S, S);
      gR.fillStyle = "rgb(235,235,235)"; gR.fillRect(0, 0, S, S);
      gM.fillStyle = "rgb(8,8,8)"; gM.fillRect(0, 0, S, S);
      for (let r = 0; r < rows; r++){
        const off = (r % 2) * (cw * 0.5);
        for (let c = -1; c <= cols; c++){
          const x = c * cw + off + 2, y = r * rh + 2, w = cw - 4, h = rh - 4;
          const dv = Math.floor(175 + rng() * 75);
          const rv = Math.floor(175 + rng() * 55);
          gD.fillStyle = `rgb(${dv},${dv},${dv})`; gD.fillRect(x, y, w, h);
          gAO.fillStyle = `rgb(${210 + Math.floor(rng() * 40)},${210 + Math.floor(rng() * 40)},${210 + Math.floor(rng() * 40)})`;
          gAO.fillRect(x + 1, y + 1, w - 2, h - 2);
          gR.fillStyle = `rgb(${rv},${rv},${rv})`; gR.fillRect(x, y, w, h);
        }
      }
      // Micro-pitting
      for (let i = 0; i < 900; i++){
        const x = rng() * S, y = rng() * S, v = Math.floor(120 + rng() * 110);
        gD.fillStyle = `rgba(${v},${v},${v},0.22)`; gD.fillRect(x, y, 2, 2);
      }
      const dImg = gD.getImageData(0, 0, S, S).data;
      for (let i = 0; i < S * S; i++) hData[i] = dImg[i * 4] / 255;
    } else if (kind === "asphalt" || kind === "concrete" || kind === "plaster"){
      const baseR = kind === "asphalt" ? 195 : (kind === "concrete" ? 215 : 228);
      gR.fillStyle = `rgb(${baseR},${baseR},${baseR})`; gR.fillRect(0, 0, S, S);
      gM.fillStyle = "rgb(10,10,10)"; gM.fillRect(0, 0, S, S);
      gAO.fillStyle = "rgb(235,235,235)"; gAO.fillRect(0, 0, S, S);
      gD.fillStyle = "rgb(128,128,128)"; gD.fillRect(0, 0, S, S);
      const grains = kind === "asphalt" ? 2600 : 1400;
      for (let i = 0; i < grains; i++){
        const x = rng() * S, y = rng() * S, r = 0.8 + rng() * (kind === "plaster" ? 3.5 : 2.2);
        const v = Math.floor(140 + rng() * 105);
        gR.fillStyle = `rgba(${v},${v},${v},0.25)`; gR.fillRect(x, y, r, r);
        gD.fillStyle = `rgba(${v},${v},${v},0.3)`; gD.fillRect(x, y, r, r);
        if (rng() < 0.2){
          gAO.fillStyle = "rgba(130,130,130,0.22)"; gAO.fillRect(x, y, r * 1.4, r * 1.4);
        }
      }
      const dImg = gD.getImageData(0, 0, S, S).data;
      for (let i = 0; i < S * S; i++) hData[i] = dImg[i * 4] / 255;
    } else if (kind === "rubber"){
      gR.fillStyle = "rgb(218,218,218)"; gR.fillRect(0, 0, S, S);
      gM.fillStyle = "rgb(5,5,5)"; gM.fillRect(0, 0, S, S);
      gAO.fillStyle = "rgb(230,230,230)"; gAO.fillRect(0, 0, S, S);
      // Tire tread ribs
      for (let y = 0; y < S; y += 16){
        gAO.fillStyle = "rgba(110,110,110,0.5)"; gAO.fillRect(0, y, S, 4);
        gR.fillStyle = "rgba(175,175,175,0.4)"; gR.fillRect(0, y + 4, S, 10);
        gD.fillStyle = "rgb(215,215,215)"; gD.fillRect(0, y + 4, S, 10);
      }
      const dImg = gD.getImageData(0, 0, S, S).data;
      for (let i = 0; i < S * S; i++) hData[i] = dImg[i * 4] / 255;
    } else {
      // Bare/brushed metal
      gR.fillStyle = "rgb(88,88,88)"; gR.fillRect(0, 0, S, S);
      gM.fillStyle = "rgb(225,225,225)"; gM.fillRect(0, 0, S, S);
      gAO.fillStyle = "rgb(242,242,242)"; gAO.fillRect(0, 0, S, S);
      for (let i = 0; i < 400; i++){
        const y = rng() * S, v = Math.floor(60 + rng() * 80);
        gR.strokeStyle = `rgba(${v},${v},${v},0.3)`; gR.beginPath(); gR.moveTo(0, y); gR.lineTo(S, y); gR.stroke();
      }
      const rImg = gR.getImageData(0, 0, S, S).data;
      for (let i = 0; i < S * S; i++) hData[i] = rImg[i * 4] / 255;
    }

    const set = {
      roughnessMap: canvasTex(cRough, false),
      metalnessMap: canvasTex(cMetal, false),
      aoMap: canvasTex(cAO, false),
      normalMap: heightToNormal(hData, S, S, kind === "stone" || kind === "brick" ? 3.2 : 1.8),
      displacementMap: canvasTex(cDisp, false)
    };
    V47.pbr[kind] = set;
    return set;
  }

  V47.makeGlass = function(color, opacity){
    const tier = TIERS[V47.q] || TIERS.high;
    const baseColor = color || 0x7aa0ba;
    let m;
    if (THREE.MeshPhysicalMaterial){
      m = new THREE.MeshPhysicalMaterial({
        color: baseColor,
        roughness: 0.06,
        metalness: 0.08,
        transmission: tier.transGlass ? 0.52 : 0.0,
        ior: 1.52,
        thickness: 0.35,
        clearcoat: tier.physGlass ? 1.0 : 0.35,
        clearcoatRoughness: 0.05,
        reflectivity: 0.95,
        envMapIntensity: tier.physGlass ? 1.75 : 1.1,
        transparent: true,
        opacity: tier.transGlass ? 0.88 : (opacity || 0.70)
      });
    } else {
      m = new THREE.MeshStandardMaterial({
        color: baseColor, roughness: 0.08, metalness: 0.6, transparent: true, opacity: opacity || 0.72
      });
    }
    m.userData = m.userData || {};
    m.userData.v47Glass = true;
    m.userData.baseOpacity = opacity || 0.72;
    V47.glassMats.push(m);
    return m;
  };

  V47.upgradePBR = function(){
    try {
      const armor = buildPBRSet("armor");
      const conc = buildPBRSet("concrete");
      const asph = buildPBRSet("asphalt");
      const rub = buildPBRSet("rubber");
      const stone = buildPBRSet("stone");
      const metal = buildPBRSet("metal");
      const tier = TIERS[V47.q] || TIERS.high;
      const seen = new Set();

      const applySet = (m, set, opts) => {
        if (!m || seen.has(m)) return;
        seen.add(m);
        if (!m.roughnessMap && set.roughnessMap) m.roughnessMap = set.roughnessMap;
        if (opts && opts.metal && !m.metalnessMap && set.metalnessMap) m.metalnessMap = set.metalnessMap;
        if (!m.aoMap && set.aoMap){ m.aoMap = set.aoMap; m.aoMapIntensity = (opts && opts.ao) || 0.65; }
        if (!m.normalMap && set.normalMap){ m.normalMap = set.normalMap; m.normalScale = new THREE.Vector2(0.7, 0.7); }
        if (opts && opts.disp && set.displacementMap){
          m.displacementMap = set.displacementMap;
          m.displacementScale = tier.dispScale;
          m.displacementBias = -tier.dispScale * 0.5;
          if (!V47.dispMats.includes(m)) V47.dispMats.push(m);
        }
        if (opts && opts.clearcoat && m.isMeshPhysicalMaterial){
          m.clearcoat = opts.clearcoat; m.clearcoatRoughness = 0.25;
        }
        m.needsUpdate = true;
      };

      // Upgrade core armour materials if exposed on window
      if (V47.ctx && V47.ctx.MAT){
        const MAT = V47.ctx.MAT;
        ["rha", "hh", "cast", "uhh", "al", "ti"].forEach(k => {
          if (MAT[k]) applySet(MAT[k], armor, { metal: true, ao: 0.7 });
        });
        if (MAT.con) applySet(MAT.con, conc, { ao: 0.75, disp: true });
        if (MAT.rub) applySet(MAT.rub, rub, { ao: 0.7 });
      }

      // Traverse scene to upgrade vehicle armour, tyres, concrete, glass
      if (V47.ctx && V47.ctx.scene){
        V47.ctx.scene.traverse(o => {
          if (!o.isMesh || !o.material) return;
          const ms = Array.isArray(o.material) ? o.material : [o.material];
          ms.forEach(m => {
            if (!m || !m.isMeshStandardMaterial || seen.has(m)) return;
            if (m.userData && m.userData.v47Glass) return;
            const c = m.color;
            if (m.transparent && m.opacity < 0.85 && m.roughness < 0.25){
              // Glass-like material on vehicles/buildings
              m.envMapIntensity = tier.physGlass ? 1.7 : 1.0;
              seen.add(m);
              return;
            }
            if (m.metalness >= 0.45 && m.roughness <= 0.65){
              applySet(m, m.metalness > 0.75 ? metal : armor, { metal: true, ao: 0.65 });
            } else if (c && c.r < 0.16 && c.g < 0.16 && c.b < 0.16 && m.roughness > 0.75){
              applySet(m, rub, { ao: 0.65 });
            } else if (c && Math.abs(c.r - c.g) < 0.08 && c.r > 0.2 && c.r < 0.35 && m.roughness > 0.8){
              applySet(m, asph, { ao: 0.55 });
            } else if (c && Math.abs(c.r - c.g) < 0.09 && c.r > 0.55 && m.roughness > 0.8){
              applySet(m, stone, { ao: 0.65 });
            }
          });
        });
      }
    } catch (e) { console.warn("v47 pbr", e); }
  };

  /* ---------- 5. Image-Based Lighting (CC0 1k HDRI via RGBELoader + PMREM + sun alignment) ---------- */
  V47.loadHDRI = function(){
    if (V47.hdrLoading || V47.hdrEnv || !THREE.RGBELoader || !THREE.PMREMGenerator || !V47.ctx) return;
    V47.hdrLoading = true;
    const { renderer, scene, S, sun } = V47.ctx;
    try {
      const loader = new THREE.RGBELoader();
      loader.load("env/day_sky_1k.hdr", function(hdrTex){
        try {
          const pm = new THREE.PMREMGenerator(renderer);
          pm.compileEquirectangularShader();
          const rt = pm.fromEquirectangular(hdrTex);
          hdrTex.dispose();
          pm.dispose();
          V47.hdrEnv = rt.texture;
          V47.hdrRT = rt;
          if (S) S.env = V47.hdrEnv;
          if (!S || !S.night){
            scene.environment = V47.hdrEnv;
            const tier = TIERS[V47.q] || TIERS.high;
            if ("environmentIntensity" in scene) scene.environmentIntensity = tier.envInt;
            // Align HDRI sun azimuth with scene sun direction
            if (scene.environmentRotation && sun){
              const az = Math.atan2(sun.position.x, sun.position.z);
              scene.environmentRotation.set(0, az - 0.65, 0);
            }
          }
        } catch (e) { console.warn("v47 hdri pmrem", e); }
      }, undefined, function(err){
        console.warn("v47 hdri load fallback", err);
      });
    } catch (e) { console.warn("v47 hdri", e); }
  };

  /* ---------- 1 & 3. Procedural Rocks, Range Props & Relief Plinths (GPU Instanced) ---------- */
  function makeDisplacedRockGeo(seed, detail){
    const rng = mulberry32(seed);
    const g = new THREE.IcosahedronGeometry(1.0, detail);
    const pos = g.attributes.position;
    const ax = rng() * 6.28, ay = rng() * 6.28, az = rng() * 6.28;
    const sx = 0.8 + rng() * 0.55, sy = 0.55 + rng() * 0.45, sz = 0.8 + rng() * 0.55;
    for (let i = 0; i < pos.count; i++){
      let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const n1 = Math.sin(x * 3.1 + ax) * Math.cos(y * 2.7 + ay) * Math.sin(z * 3.3 + az);
      const n2 = Math.sin(x * 7.3 - az) * Math.sin(z * 6.9 + ax) * 0.35;
      const d = 1.0 + n1 * 0.24 + n2 * 0.14;
      x *= d * sx; y *= d * sy; z *= d * sz;
      if (y < -0.35) y = -0.35 + (y + 0.35) * 0.3; // flatter base
      pos.setXYZ(i, x, y, z);
    }
    g.computeVertexNormals();
    return g;
  }

  V47.buildProceduralWorld = function(){
    if (!V47.ctx || !V47.ctx.WORLD || !V47.ctx.WORLD.root || V47._worldBuilt) return;
    V47._worldBuilt = true;
    const { WORLD, wH } = V47.ctx;
    const wg = WORLD.root;
    const rng = mulberry32(4702026);
    const stoneSet = buildPBRSet("stone");

    // 2 procedural displaced rock archetypes, GPU instanced (max 720, scaled by tier via .count)
    const maxRocks = 720;
    const half = maxRocks >> 1;
    const rockMat = new THREE.MeshStandardMaterial({
      color: 0x8a877d,
      roughness: 0.92,
      metalness: 0.04,
      normalMap: stoneSet.normalMap,
      normalScale: new THREE.Vector2(1.1, 1.1),
      roughnessMap: stoneSet.roughnessMap,
      aoMap: stoneSet.aoMap,
      aoMapIntensity: 0.75
    });

    const dummy = new THREE.Object3D();
    const col = new THREE.Color();
    for (let k = 0; k < 2; k++){
      const geo = makeDisplacedRockGeo(4701 + k * 97, 2);
      const im = new THREE.InstancedMesh(geo, rockMat, half);
      im.castShadow = true;
      im.receiveShadow = true;
      im.raycast = () => {};
      let n = 0, guard = 0;
      while (n < half && guard++ < half * 10){
        const ang = rng() * 6.283;
        const dist = 36 + Math.pow(rng(), 0.72) * 520;
        const x = Math.cos(ang) * dist;
        const z = 120 + Math.sin(ang) * dist;
        // Keep firing range corridor & building footprint clear
        if (Math.abs(x) < 28 && z > -50 && z < 260) continue;
        if (Math.abs(x) < 88 && z > 60 && z < 210) continue;
        const h = wH(x, z);
        // Compute local slope to bias boulders onto hillsides & ridges
        const hx = wH(x + 2, z) - h, hz = wH(x, z + 2) - h;
        const slope = Math.hypot(hx, hz) / 2;
        if (slope < 0.06 && rng() < 0.65) continue;
        const sc = (0.45 + Math.pow(rng(), 1.6) * 3.4) * (1 + Math.min(1.5, slope * 2.2));
        dummy.position.set(x, h - sc * 0.18, z);
        dummy.rotation.set((rng() - 0.5) * 0.4, rng() * 6.283, (rng() - 0.5) * 0.4);
        dummy.scale.set(sc * (0.8 + rng() * 0.4), sc * (0.65 + rng() * 0.5), sc * (0.8 + rng() * 0.4));
        dummy.updateMatrix();
        im.setMatrixAt(n, dummy.matrix);
        const shade = 0.72 + rng() * 0.42;
        col.setRGB(shade * 0.96, shade * 0.94, shade * 0.88);
        im.setColorAt(n, col);
        n++;
      }
      im.count = Math.min(n, Math.floor((TIERS[V47.q] || TIERS.high).rockCount / 2));
      im.userData.maxCount = n;
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
      wg.add(im);
      V47.rockMeshes.push(im);
    }

    // Procedural range perimeter posts / markers (GPU instanced) + subdivided stone relief blocks near firing line
    const postGeo = new THREE.CylinderGeometry(0.08, 0.11, 1.4, 8);
    postGeo.translate(0, 0.7, 0);
    const postMat = new THREE.MeshStandardMaterial({
      color: 0x7a6a52, roughness: 0.92, metalness: 0.02,
      normalMap: stoneSet.normalMap, aoMap: stoneSet.aoMap, aoMapIntensity: 0.6
    });
    const maxProps = 64;
    const posts = new THREE.InstancedMesh(postGeo, postMat, maxProps);
    posts.castShadow = true; posts.receiveShadow = true; posts.raycast = () => {};
    let pn = 0;
    for (let i = 0; i < 32; i++){
      const z = -10 + i * 18;
      [-22, 22].forEach(x => {
        if (pn >= maxProps) return;
        const jx = x + (rng() - 0.5) * 1.4, jz = z + (rng() - 0.5) * 2.0;
        dummy.position.set(jx, wH(jx, jz) - 0.05, jz);
        dummy.rotation.set((rng() - 0.5) * 0.14, rng() * 6.283, (rng() - 0.5) * 0.14);
        dummy.scale.set(1, 0.85 + rng() * 0.35, 1);
        dummy.updateMatrix();
        posts.setMatrixAt(pn++, dummy.matrix);
      });
    }
    posts.count = Math.min(pn, (TIERS[V47.q] || TIERS.high).propCount);
    posts.userData.maxCount = pn;
    posts.instanceMatrix.needsUpdate = true;
    wg.add(posts);
    V47.propMeshes.push(posts);

    // Subdivided stone/brick relief plinths along firing line perimeter (real vertex displacement on high/ultra!)
    const reliefGeo = new THREE.BoxGeometry(2.6, 0.95, 0.75, 16, 8, 6);
    const reliefMat = new THREE.MeshStandardMaterial({
      color: 0xb9b1a3,
      roughness: 0.9,
      metalness: 0.04,
      normalMap: stoneSet.normalMap,
      normalScale: new THREE.Vector2(1.2, 1.2),
      roughnessMap: stoneSet.roughnessMap,
      aoMap: stoneSet.aoMap,
      aoMapIntensity: 0.75,
      displacementMap: stoneSet.displacementMap,
      displacementScale: (TIERS[V47.q] || TIERS.high).dispScale,
      displacementBias: -(TIERS[V47.q] || TIERS.high).dispScale * 0.5
    });
    V47.dispMats.push(reliefMat);
    const plinths = new THREE.InstancedMesh(reliefGeo, reliefMat, 12);
    plinths.castShadow = true; plinths.receiveShadow = true; plinths.raycast = () => {};
    let pln = 0;
    for (let i = 0; i < 6; i++){
      [-14.5, 14.5].forEach(x => {
        const z = -6 + i * 16;
        dummy.position.set(x, wH(x, z) + 0.42, z);
        dummy.rotation.set(0, Math.PI / 2 + (rng() - 0.5) * 0.05, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        plinths.setMatrixAt(pln++, dummy.matrix);
      });
    }
    plinths.instanceMatrix.needsUpdate = true;
    wg.add(plinths);
    V47.propMeshes.push(plinths);

    V47.instStats.rocks = maxRocks;
    V47.instStats.props = pn + pln;
  };

  /* ---------- 2. Dynamic Shell Crater Vertex Displacement on Terrain ---------- */
  V47.deformCrater = function(worldPos, radius){
    if (!worldPos || !V47.ctx) return;
    const r = Math.max(1.2, Math.min(9.0, radius || 2.8));
    const depth = Math.min(1.65, r * 0.24);
    const cx = worldPos.x, cz = worldPos.z;
    window.V47_CRATERS.push({ x: cx, z: cz, r, depth });
    if (window.V47_CRATERS.length > 48) window.V47_CRATERS.shift();
    V47.instStats.craters = window.V47_CRATERS.length;

    const deformGeo = (mesh) => {
      if (!mesh || !mesh.geometry || !mesh.geometry.attributes || !mesh.geometry.attributes.position) return;
      const g = mesh.geometry, pos = g.attributes.position;
      const rRim = r * 1.5;
      const rRim2 = rRim * rRim;
      const inv = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
      const lp = new THREE.Vector3(cx, 0, cz).applyMatrix4(inv);
      let dirty = false;
      for (let i = 0; i < pos.count; i++){
        const vx = pos.getX(i), vz = pos.getZ(i);
        const dx = vx - lp.x, dz = vz - lp.z;
        const d2 = dx * dx + dz * dz;
        if (d2 >= rRim2) continue;
        const d = Math.sqrt(d2) / r;
        let dy = 0;
        if (d < 1.0){
          const k = 1.0 - d * d;
          dy = -depth * k * k;
        } else {
          const t = (d - 1.0) / 0.5;
          const rim = Math.sin(t * Math.PI);
          dy = depth * 0.24 * rim * rim;
        }
        pos.setY(i, pos.getY(i) + dy);
        dirty = true;
      }
      if (dirty){
        pos.needsUpdate = true;
        g.computeVertexNormals();
      }
    };

    try {
      if (V47.ctx.WORLD && V47.ctx.WORLD.terrain) deformGeo(V47.ctx.WORLD.terrain);
    } catch (e) { console.warn("v47 crater deform", e); }
  };

  /* Rebuild terrain mesh at tier's tessellation density (preserving craters via wH) */
  V47.rebuildTerrain = function(tier){
    if (!V47.ctx || !V47.ctx.WORLD || !V47.ctx.WORLD.terrain || !V47.ctx.wTerrainGeo) return;
    if (V47._lastTerrainN === tier.terrainN) return;
    try {
      const oldGeo = V47.ctx.WORLD.terrain.geometry;
      const newGeo = V47.ctx.wTerrainGeo(tier.terrainN);
      V47.ctx.WORLD.terrain.geometry = newGeo;
      if (oldGeo) oldGeo.dispose();
      V47._lastTerrainN = tier.terrainN;
    } catch (e) { console.warn("v47 terrain rebuild", e); }
  };

  /* ---------- 7. Volumetric Light ShaderPass (God Rays + Volumetric Dust / Explosion Scatter) ---------- */
  V47.createVolumetricPass = function(tier){
    if (!THREE.ShaderPass || !tier || tier.volLight <= 0) return null;
    const pass = new THREE.ShaderPass({
      uniforms: {
        tDiffuse: { value: null },
        uSunPos: { value: new THREE.Vector2(0.35, 0.78) },
        uSunVis: { value: 0.0 },
        uSunCol: { value: new THREE.Color(1.0, 0.90, 0.72) },
        uWeight: { value: tier.volLight },
        uSamples: { value: tier.volSamples },
        uDust: { value: tier.volDust },
        uTime: { value: 0.0 },
        uBurstPos: { value: new THREE.Vector2(0.5, 0.5) },
        uBurstInt: { value: 0.0 }
      },
      vertexShader: "varying vec2 vUv;void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}",
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform vec2 uSunPos, uBurstPos;
        uniform float uSunVis, uWeight, uSamples, uDust, uTime, uBurstInt;
        uniform vec3 uSunCol;
        varying vec2 vUv;
        float vhash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
        void main(){
          vec4 base = texture2D(tDiffuse, vUv);
          vec3 col = base.rgb;
          if (uSunVis > 0.005 && uWeight > 0.005) {
            vec2 delta = (vUv - uSunPos);
            float distToSun = length(delta);
            vec2 stepUv = delta * (0.86 / max(uSamples, 1.0));
            float jitter = vhash(vUv * 417.0 + fract(uTime * 0.7)) - 0.5;
            vec2 uv = vUv - stepUv * jitter;
            float decay = 1.0;
            vec3 acc = vec3(0.0);
            for (int i = 0; i < 64; i++) {
              if (float(i) >= uSamples) break;
              uv -= stepUv;
              if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) break;
              vec3 s = texture2D(tDiffuse, uv).rgb;
              float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));
              float skyMask = smoothstep(0.55, 0.96, lum);
              acc += s * skyMask * decay;
              decay *= 0.955;
            }
            acc /= max(uSamples, 1.0);
            float radial = exp(-distToSun * 1.45);
            float dust = 1.0 + uDust * 0.35 * sin(vUv.x * 18.0 + uTime * 0.25) * cos(vUv.y * 12.0 - uTime * 0.18);
            col += acc * uSunCol * (uWeight * 1.15 * uSunVis * dust) + uSunCol * radial * (0.16 * uWeight * uSunVis * (0.5 + 0.5 * uDust));
          }
          if (uBurstInt > 0.005) {
            vec2 bd = vUv - uBurstPos;
            float br = length(bd);
            float halo = exp(-br * 5.2) * uBurstInt;
            float rays = (0.7 + 0.3 * sin(atan(bd.y, bd.x) * 9.0 + uTime * 3.0)) * exp(-br * 3.0) * uBurstInt * 0.35;
            col += vec3(1.0, 0.68, 0.32) * (halo + rays) * (0.45 + 0.55 * uDust);
          }
          gl_FragColor = vec4(col, base.a);
        }
      `
    });
    V47.volPass = pass;
    return pass;
  };

  /* 3D Subtle Volumetric Sun Shaft Cones + Dust around Range (High/Ultra) */
  V47.buildSunShafts = function(){
    if (!V47.ctx || !V47.ctx.scene || V47.shaftGroup) return;
    const g = new THREE.Group();
    g.name = "v47SunShafts";
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uCol: { value: new THREE.Color(1.0, 0.93, 0.78) },
        uOpacity: { value: 0.055 }
      },
      vertexShader: `
        varying vec2 vUv; varying vec3 vN; varying vec3 vV;
        void main(){
          vUv = uv;
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vN = normalize(mat3(modelMatrix) * normal);
          vV = normalize(cameraPosition - wp.xyz);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uTime, uOpacity; uniform vec3 uCol;
        varying vec2 vUv; varying vec3 vN; varying vec3 vV;
        void main(){
          float edge = pow(abs(dot(normalize(vN), normalize(vV))), 1.6);
          float fadeY = smoothstep(0.0, 0.25, vUv.y) * smoothstep(1.0, 0.12, vUv.y);
          float dust = 0.72 + 0.28 * sin(vUv.y * 22.0 - uTime * 0.4 + vUv.x * 9.0);
          gl_FragColor = vec4(uCol, edge * fadeY * dust * uOpacity);
        }
      `
    });
    const coneGeo = new THREE.CylinderGeometry(3.5, 16.0, 95.0, 14, 1, true);
    const coords = [[-22, 36, 40], [18, 38, 95], [-10, 42, 145], [32, 40, 185]];
    coords.forEach(([x, y, z]) => {
      const m = new THREE.Mesh(coneGeo, mat);
      m.position.set(x, y, z);
      m.rotation.set(0.32, 0.1, 0.48);
      m.raycast = () => {};
      g.add(m);
    });
    V47.shaftMat = mat;
    V47.shaftGroup = g;
    V47.ctx.scene.add(g);
  };

  /* ---------- 8. Raymarched Volumetric Explosion Fireball / Smoke Volumes (High/Ultra) ---------- */
  function createRaymarchedVolumeMesh(){
    const geo = new THREE.SphereGeometry(1.0, 20, 14);
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.BackSide,
      uniforms: {
        uAge: { value: 0 },
        uTime: { value: 0 },
        uSteps: { value: 18 },
        uCenter: { value: new THREE.Vector3() },
        uRadius: { value: 3.0 },
        uSunDir: { value: new THREE.Vector3(-0.4, 0.75, 0.3).normalize() }
      },
      vertexShader: `
        varying vec3 vWP;
        void main(){
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWP = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uAge, uTime, uSteps, uRadius;
        uniform vec3 uCenter, uSunDir;
        varying vec3 vWP;
        float rhash(vec3 p){
          p = fract(p * 0.3183099 + vec3(0.1, 0.2, 0.3));
          p *= 17.0;
          return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
        }
        float rnoise(vec3 x){
          vec3 i = floor(x), f = fract(x);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(mix(rhash(i), rhash(i + vec3(1,0,0)), f.x), mix(rhash(i + vec3(0,1,0)), rhash(i + vec3(1,1,0)), f.x), f.y),
            mix(mix(rhash(i + vec3(0,0,1)), rhash(i + vec3(1,0,1)), f.x), mix(rhash(i + vec3(0,1,1)), rhash(i + vec3(1,1,1)), f.x), f.y),
            f.z
          );
        }
        float rfbm(vec3 p){
          float s = 0.0, a = 0.5;
          for (int i = 0; i < 4; i++){ s += a * rnoise(p); p = p * 2.05 + vec3(7.1, -3.4, 5.2); a *= 0.5; }
          return s;
        }
        void main(){
          vec3 ro = cameraPosition;
          vec3 rd = normalize(vWP - ro);
          vec3 oc = ro - uCenter;
          float b = dot(oc, rd);
          float c = dot(oc, oc) - uRadius * uRadius;
          float h = b * b - c;
          if (h < 0.0) discard;
          h = sqrt(h);
          float t0 = max(0.0, -b - h);
          float t1 = -b + h;
          if (t1 <= t0) discard;
          float dt = (t1 - t0) / uSteps;
          vec3 sum = vec3(0.0);
          float tr = 1.0;
          float fireMix = exp(-uAge * 2.8);
          float fade = smoothstep(1.0, 0.72, uAge);
          for (int i = 0; i < 28; i++){
            if (float(i) >= uSteps || tr < 0.04) break;
            float t = t0 + (float(i) + 0.5) * dt;
            vec3 p = (ro + rd * t - uCenter) / uRadius;
            float r = length(p);
            float n = rfbm(p * 2.4 - vec3(0.0, uTime * 1.1, 0.0));
            float dens = clamp((1.0 - r - 0.15 + (n - 0.45) * 0.85) * 2.2, 0.0, 1.0) * fade;
            if (dens > 0.01){
              float lit = clamp(0.45 + 0.55 * dot(normalize(p + 0.001), uSunDir), 0.15, 1.0);
              vec3 smokeCol = vec3(0.16, 0.15, 0.14) * lit;
              float core = smoothstep(0.75, 0.1, r) * fireMix;
              vec3 fireCol = mix(vec3(1.0, 0.32, 0.04), vec3(1.0, 0.92, 0.58), clamp(core * 1.4, 0.0, 1.0));
              vec3 col = mix(smokeCol, fireCol * 2.6, clamp(core * 1.25, 0.0, 1.0));
              float a = 1.0 - exp(-dens * dt * 1.35 / max(uRadius * 0.35, 0.5));
              sum += tr * col * a;
              tr *= (1.0 - a);
            }
          }
          float alpha = 1.0 - tr;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(sum / max(alpha, 0.001), alpha);
        }
      `
    });
    const m = new THREE.Mesh(geo, mat);
    m.visible = false;
    m.raycast = () => {};
    m.frustumCulled = false;
    return m;
  }

  V47.onImpact = function(worldPos, cal){
    if (!worldPos || !V47.ctx) return;
    const tier = TIERS[V47.q] || TIERS.high;
    const strength = Math.min(1.4, Math.max(0.35, (cal || 100) / 120));
    // Trigger volumetric dust/light flash on medium+
    if (tier.volLight > 0){
      V47.bursts.push({ pos: worldPos.clone(), age: 0, dur: 0.9, power: strength });
      if (V47.bursts.length > 6) V47.bursts.shift();
    }
    // Spawn raymarched volumetric explosion sphere on high/ultra
    if (tier.raymarchExp > 0 && V47.ctx.scene){
      let mesh = V47.rmPool.pop();
      if (!mesh){
        mesh = createRaymarchedVolumeMesh();
        V47.ctx.scene.add(mesh);
      }
      const r0 = 1.2 + strength * 2.4;
      mesh.position.copy(worldPos).add(new THREE.Vector3(0, r0 * 0.55, 0));
      mesh.scale.setScalar(r0);
      mesh.material.uniforms.uCenter.value.copy(mesh.position);
      mesh.material.uniforms.uRadius.value = r0;
      mesh.material.uniforms.uAge.value = 0;
      mesh.material.uniforms.uSteps.value = tier.raymarchExp >= 2 ? 26 : 16;
      mesh.visible = true;
      V47.rmActive.push({ mesh, age: 0, dur: 2.8 + strength * 1.4, r0, r1: r0 * 2.4 });
    }
  };

  /* ---------- Per-frame update ---------- */
  V47.tick = function(dt){
    if (!V47.ctx) return;
    const { camera, sun, S, WORLD } = V47.ctx;
    const t = performance.now() * 0.001;
    const tier = TIERS[V47.q] || TIERS.high;
    if (!V47._v3) V47._v3 = new THREE.Vector3();

    // Update Volumetric Light ShaderPass uniforms
    if (V47.volPass && V47.volPass.uniforms){
      const u = V47.volPass.uniforms;
      u.uTime.value = t;
      const sunDir = V47._v3.copy(sun.position).sub(sun.target ? sun.target.position : V47._v3.clone().set(0,0,0)).normalize();
      const camDir = new THREE.Vector3();
      camera.getWorldDirection(camDir);
      const facing = camDir.dot(sunDir);
      const sp = sunDir.clone().multiplyScalar(500).add(camera.position).project(camera);
      u.uSunPos.value.set(sp.x * 0.5 + 0.5, sp.y * 0.5 + 0.5);
      const nightK = (S && S.night) ? 0.0 : 1.0;
      u.uSunVis.value = Math.max(0, Math.min(1, (facing + 0.15) / 0.85)) * nightK;
      u.uWeight.value = tier.volLight;
      u.uSamples.value = tier.volSamples;
      u.uDust.value = tier.volDust;

      // Active explosion volumetric flash
      let bestInt = 0, bx = 0.5, by = 0.5;
      for (let i = V47.bursts.length - 1; i >= 0; i--){
        const b = V47.bursts[i];
        b.age += dt;
        if (b.age >= b.dur){ V47.bursts.splice(i, 1); continue; }
        const k = Math.pow(1 - b.age / b.dur, 1.8) * b.power;
        if (k > bestInt){
          const bp = b.pos.clone().project(camera);
          if (bp.z < 1.0){
            bestInt = k; bx = bp.x * 0.5 + 0.5; by = bp.y * 0.5 + 0.5;
          }
        }
      }
      u.uBurstPos.value.set(bx, by);
      u.uBurstInt.value = bestInt;
    }

    // Update 3D volumetric sun shafts
    if (V47.shaftGroup && V47.shaftMat){
      const showShafts = tier.volDust >= 0.75 && !(S && S.night);
      V47.shaftGroup.visible = showShafts;
      if (showShafts){
        V47.shaftMat.uniforms.uTime.value = t;
        V47.shaftMat.uniforms.uOpacity.value = tier.volDust * 0.055;
      }
    }

    // Update raymarched explosion volumes
    for (let i = V47.rmActive.length - 1; i >= 0; i--){
      const e = V47.rmActive[i];
      e.age += dt;
      if (e.age >= e.dur){
        e.mesh.visible = false;
        V47.rmPool.push(e.mesh);
        V47.rmActive.splice(i, 1);
        continue;
      }
      const p = e.age / e.dur;
      const r = e.r0 + (e.r1 - e.r0) * Math.pow(p, 0.55);
      e.mesh.position.y += dt * (1.8 * (1 - p * 0.6));
      e.mesh.scale.setScalar(r);
      const u = e.mesh.material.uniforms;
      u.uAge.value = p;
      u.uTime.value = t;
      u.uCenter.value.copy(e.mesh.position);
      u.uRadius.value = r;
      if (sun) u.uSunDir.value.copy(sun.position).normalize();
    }

    // Keep sky & ground shader tier uniforms in sync
    if (WORLD && WORLD.U){
      if (WORLD.U.cloudSteps) WORLD.U.cloudSteps.value = tier.cloudSteps;
      if (WORLD.U.triplanar) WORLD.U.triplanar.value = tier.triplanar;
    }
  };

  /* ---------- Quality Tier Hook + Settings Info Line ---------- */
  V47.onQuality = function(q){
    if (!TIERS[q]) q = "high";
    V47.q = q;
    const tier = TIERS[q];
    try {
      // Update settings info line «Графика: техники»
      const el = document.getElementById("gfxTech");
      if (el) el.innerHTML = `<b>Графика: техники (${tier.label}):</b> ${tier.tech}`;

      // Update sky raymarched cloud steps & terrain triplanar uniform
      if (V47.ctx && V47.ctx.WORLD && V47.ctx.WORLD.U){
        if (V47.ctx.WORLD.U.cloudSteps) V47.ctx.WORLD.U.cloudSteps.value = tier.cloudSteps;
        if (V47.ctx.WORLD.U.triplanar) V47.ctx.WORLD.U.triplanar.value = tier.triplanar;
      }

      // Rebuild terrain tessellation for tier
      V47.rebuildTerrain(tier);

      // Scale instanced rock & prop counts
      const halfRocks = Math.floor(tier.rockCount / 2);
      V47.rockMeshes.forEach(im => { im.count = Math.min(im.userData.maxCount || halfRocks, halfRocks); });
      if (V47.propMeshes[0]){
        const pm = V47.propMeshes[0];
        pm.count = Math.min(pm.userData.maxCount || tier.propCount, tier.propCount);
      }

      // Clear volPass reference when disabled on low
      if (tier.volLight <= 0) V47.volPass = null;

      // Scale grass instance count for phone-safe low tier
      if (V47.ctx && V47.ctx.WORLD && V47.ctx.WORLD.grass){
        const gr = V47.ctx.WORLD.grass;
        if (!gr.userData.v47BaseCount) gr.userData.v47BaseCount = gr.count;
        gr.count = Math.max(100, Math.round(gr.userData.v47BaseCount * (tier.grassScale || 1.0)));
      }

      // Update MeshPhysical glass clearcoat / transmission
      V47.glassMats.forEach(m => {
        if ("transmission" in m) m.transmission = tier.transGlass ? 0.52 : 0.0;
        if ("clearcoat" in m) m.clearcoat = tier.physGlass ? 1.0 : 0.35;
        m.opacity = tier.transGlass ? 0.88 : (m.userData.baseOpacity || 0.70);
        m.envMapIntensity = tier.physGlass ? 1.85 : 1.05;
        m.needsUpdate = true;
      });

      // Update surface displacement scale
      V47.dispMats.forEach(m => {
        m.displacementScale = tier.dispScale;
        m.displacementBias = -tier.dispScale * 0.5;
        m.needsUpdate = true;
      });

      // Update HDRI environment intensity
      if (V47.ctx && V47.ctx.scene && "environmentIntensity" in V47.ctx.scene){
        V47.ctx.scene.environmentIntensity = tier.envInt;
      }
      if (V47.hdrEnv && V47.ctx && V47.ctx.scene && !(V47.ctx.S && V47.ctx.S.night)){
        V47.ctx.scene.environment = V47.hdrEnv;
      }
    } catch (e) { console.warn("v47 onQuality", e); }
  };

  V47.init = function(ctx){
    V47.ctx = ctx;
    V47.q = (ctx.V45G && ctx.V45G.q) || "high";
    V47.loadHDRI();
    V47.buildProceduralWorld();
    V47.buildSunShafts();
    V47.upgradePBR();
    V47.onQuality(V47.q);
    // Re-upgrade PBR after vehicle/building builds
    setTimeout(() => V47.upgradePBR(), 1500);
  };

  window.V47 = V47;
})();
