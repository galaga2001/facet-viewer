// Surface finishes. A SOLIDWORKS file names each part's appearance (e.g. ...\metal\aluminum\satin finish aluminum.p2m)
// but doesn't contain its images, so the name is matched to a shine/metal setting here. The colour always comes from the file.

// first match wins; [words in the name, roughness]
const METAL = [
  [/rust|corrod|wrought/, 0.82, 0.45],
  [/sandblast|cast|chain|lead/, 0.6],
  [/matte/, 0.54],
  [/galvani[sz]ed|treadplate|knurled/, 0.42],
  [/satin/, 0.38],
  [/brushed|machined|anodi[sz]ed/, 0.34],
  [/burnished/, 0.28],
  [/chrom|mirror|mercury/, 0.07],
  [/polished|gold|silver|platinum/, 0.17],
];
const OTHER = [
  // [folder, [[words, roughness]...], roughness otherwise, metalness]
  [/^glass/, [[/frost|textur/, 0.45]], 0.06],
  [/^plastics?/, [
    [/clear plastic|translucent/, 0.12], [/high gloss/, 0.16], [/medium gloss/, 0.32], [/low gloss/, 0.46],
    [/satin/, 0.55], [/soft touch|rough|edm|eroded|textured|bumpy/, 0.76], [/composite|carbon/, 0.3], [/wax|resin|smooth/, 0.4],
  ], 0.5],
  [/^painted|carpaint|\/paint/, [[/car/, 0.14], [/powder/, 0.5]], 0.38, 0.15],
  [/^rubber/, [[/\/gloss/, 0.42]], 0.9],
  [/wood/, [[/unfinished|bark/, 0.85], [/satin/, 0.5], [/polished|gloss/, 0.24]], 0.62],
  [/^stones?/, [[/polished|marble|granite|glazed|tile/, 0.26]], 0.88],
  [/^fabric|\/fabric/, [], 0.97],
];

// Textured wood is stored as white (its colour is in SOLIDWORKS' own image), so each species needs a colour here.
const WOODS = [
  [/walnut/, '#72472b'], [/mahogany/, '#7a3b26'], [/rosewood/, '#5e2f24'], [/cherry/, '#9c5a34'], [/teak/, '#94643a'],
  [/oak/, '#b58a57'], [/pine|spruce/, '#d6ae74'], [/ash|beech/, '#cda677'], [/birch|maple/, '#dcbd8e'], [/satinwood/, '#c89a52'],
];
export const woodColor = (label) => WOODS.find(([re]) => re.test(label.toLowerCase()))?.[1] || '#b08050';

// path of the .p2m as stored -> { label, roughness, metalness, pattern } or null for a plain colour / unknown appearance
export function finishOf(path) {
  if (!path) return null;
  const p = path.replace(/\\/g, '/').replace(/^.*\/graphics\/materials\//i, '').replace(/\.p2m$/i, '');
  const key = p.toLowerCase().replace(/^legacy\//, '');
  const base = p.split('/').pop();
  if (/^(color|texture)$/i.test(base)) return null;
  const label = /^white-pw-mt/i.test(base) ? 'Textured plastic' : base.charAt(0).toUpperCase() + base.slice(1).replace(/ 2d$/i, '');
  if (/^metals?\//.test(key)) {
    const name = key.replace(/^metals?\//, '');
    const hit = METAL.find(([re]) => re.test(name));
    return { label, roughness: hit ? hit[1] : 0.32, metalness: hit?.[2] ?? 0.92, pattern: /brushed/.test(name) ? 'brushed' : null };
  }
  for (const [folder, kinds, rest, metalness = 0] of OTHER) {
    if (!folder.test(key)) continue;
    return { label, roughness: kinds.find(([re]) => re.test(key))?.[1] ?? rest, metalness, pattern: /wood/.test(key) && !/bark|patterned/.test(key) ? 'wood' : null };
  }
  return { label, roughness: 0.52, metalness: 0.05 };
}
