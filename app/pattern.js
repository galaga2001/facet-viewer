// Surface patterns drawn by the GPU, no images: wood grain and brushed metal.
// They are computed from the point's position inside the part (metres), so no texture mapping is needed, the grain
// carries round corners, and board ends show end grain. The grain runs along the part's longest side.
import * as THREE from 'three';

const COMMON = /* glsl */`
varying vec3 vPat;
uniform mat3 uPatAxes;   // part space -> (along the grain, across, through the thickness)
uniform vec3 uPatCentre;
uniform vec3 uPatSeed;
uniform float uPatScale;
float patHash(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float patNoise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(patHash(i), patHash(i + vec3(1,0,0)), f.x), mix(patHash(i + vec3(0,1,0)), patHash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(patHash(i + vec3(0,0,1)), patHash(i + vec3(1,0,1)), f.x), mix(patHash(i + vec3(0,1,1)), patHash(i + vec3(1,1,1)), f.x), f.y), f.z);
}
// detail finer than a pixel fades to its average instead of shimmering
float patSeen(vec3 p) { vec3 w = fwidth(p); return 1.0 - smoothstep(0.35, 1.0, max(w.x, max(w.y, w.z))); }
`;
const KINDS = {
  wood: /* glsl */`
  vec3 q = uPatAxes * (vPat - uPatCentre) / uPatScale;
  // growth rings: tubes round a wandering, slightly tilted heart below the board, which gives the arched "cathedral" grain
  vec3 wq = q + uPatSeed;
  float r = length(vec2(q.y + 0.10 * (patNoise(vec3(wq.x * 1.3, 0.5, uPatSeed.z)) - 0.5), q.z + 0.075 + 0.05 * q.x))
          + 0.020 * patNoise(vec3(wq.x * 1.7, wq.yz * 8.0)) + 0.0030 * patNoise(vec3(wq.x * 7.0, wq.yz * 45.0));
  float v = r / 0.0085;
  float ring = fract(v);
  ring = smoothstep(0.25, 0.88, ring) * (1.0 - smoothstep(0.92, 1.0, ring));
  ring = mix(0.36, ring * (0.65 + 0.7 * patHash(vec3(floor(v), 1.0, 7.0))), 1.0 - smoothstep(0.3, 0.9, fwidth(v)));
  vec3 fp = vec3(wq.x * 14.0, wq.yz * 900.0), pp = vec3(wq.x * 45.0, wq.yz * 1500.0);
  float fibre = (patNoise(fp) - 0.5) * patSeen(fp);
  float pore = smoothstep(0.70, 0.86, patNoise(pp)) * patSeen(pp);
  float tone = patNoise(vec3(wq.x * 2.0, wq.yz * 14.0)) - 0.5;
  float patDark = clamp(1.17 - 0.50 * ring + 0.20 * fibre + 0.22 * tone - 0.28 * pore, 0.35, 1.4);
  diffuseColor.rgb *= vec3(patDark, pow(patDark, 1.12), pow(patDark, 1.25)); // dark grain is also redder
  float patRough = 0.10 * ring + 0.12 * pore;`,
  brushed: /* glsl */`
  vec3 q = uPatAxes * (vPat - uPatCentre) / uPatScale + uPatSeed;
  // brush lines are finer than a pixel at most zooms, so draw them about 3 pixels wide: two octaves cross-faded by zoom
  vec2 px = fwidth(q.yz);
  float oct = clamp(log2(1.0 / (3.0 * max(max(px.x, px.y), 1e-6))), 7.0, 13.0);
  float f0 = exp2(floor(oct)), f1 = f0 * 2.0;
  vec3 a = vec3(q.x * f0 * 0.012, q.yz * f0), b = vec3(q.x * f1 * 0.012, q.yz * f1), c = vec3(q.x * f0 * 0.006, q.yz * f0 * 0.3);
  float line = mix(patNoise(a), patNoise(b), fract(oct)) - 0.5 + 0.5 * (patNoise(c) - 0.5);
  line *= patSeen(a);
  diffuseColor.rgb *= 1.0 + 0.40 * line;
  float patRough = 0.30 * line;`,
};
const none = () => {};

// kind: 'wood' | 'brushed' | null; geometry must have its bounding box; seed keeps two boards from looking identical
export function setPattern(material, kind, geometry, seed = 0) {
  if ((material.userData.pattern || null) === (kind || null)) return;
  material.userData.pattern = kind || null;
  material.dispose(); // three.js would otherwise bring back an earlier shader without this pattern's uniforms (grain runs the wrong way)
  material.customProgramCacheKey = () => `pattern:${kind || ''}`;
  material.needsUpdate = true;
  if (!kind) { material.onBeforeCompile = none; return; }
  const size = geometry.boundingBox.getSize(new THREE.Vector3());
  const unit = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
  const [l, w, t] = [0, 1, 2].sort((a, b) => size.getComponent(b) - size.getComponent(a)).map((k) => unit[k]);
  const uniforms = {
    uPatAxes: { value: new THREE.Matrix3().set(l.x, l.y, l.z, w.x, w.y, w.z, t.x, t.y, t.z) },
    uPatCentre: { value: geometry.boundingBox.getCenter(new THREE.Vector3()) },
    uPatSeed: { value: new THREE.Vector3((seed * 0.731) % 7, (seed * 0.177) % 3, (seed * 0.093) % 3) },
    // true size on furniture-sized parts; finer on small ones so the pattern still reads
    uPatScale: { value: kind === 'wood' ? Math.min(1, Math.max(0.2, Math.max(size.x, size.y, size.z) / 0.3)) : 1 },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vPat;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPat = position;');
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\n${COMMON}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${KINDS[kind]}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + patRough, 0.05, 1.0);');
  };
}
