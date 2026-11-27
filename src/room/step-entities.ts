// STEP（ISO 10303-21）の文を読む小さな道具（src/room/step.ts・src/room/step-shell.ts で使う）

/** DATA 部の文を「#番号 → (種類, 引数の文字列)」にする。複合の実体 #n=( A() B() ) は、種類を '' にして中身をそのまま持つ */
export function readEntities(text: string): Map<number, { type: string; args: string }> {
  const data = text.slice(text.indexOf('DATA;') + 5);
  const out = new Map<number, { type: string; args: string }>();
  let start = 0;
  let quoted = false;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === "'") quoted = !quoted;
    else if (c === ';' && !quoted) {
      const stmt = data.slice(start, i).replace(/\/\*[\s\S]*?\*\//g, '').trim();
      start = i + 1;
      const m = /^#(\d+)\s*=\s*([A-Z0-9_]*)\s*\(([\s\S]*)\)$/.exec(stmt);
      if (m) out.set(Number(m[1]), { type: m[2]!, args: m[3]! });
    }
  }
  return out;
}

export const refs = (s: string): number[] => [...s.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
export const lastNumbers = (s: string): number[] => {
  const m = /\(([^()]*)\)\s*$/.exec(s);
  return m ? m[1]!.split(',').map(Number) : [];
};

/** 長さの単位（m）。GLOBAL_UNIT_ASSIGNED_CONTEXT の長さの単位から決める。分からなければ mm とみなす */
export function lengthUnitM(ents: Map<number, { type: string; args: string }>): number {
  for (const e of ents.values()) {
    if (e.type !== '' || !e.args.includes('LENGTH_UNIT')) continue;
    const si = /SI_UNIT\(\s*([.$A-Z]+)\s*,\s*\.METRE\.\s*\)/.exec(e.args);
    if (si) {
      const prefix = si[1]!.replace(/\./g, '');
      return ({ MILLI: 1e-3, CENTI: 1e-2, DECI: 1e-1, KILO: 1e3 } as Record<string, number>)[prefix] ?? 1;
    }
    const conv = /CONVERSION_BASED_UNIT\(\s*'([^']*)'/.exec(e.args);
    if (conv) return ({ INCH: 0.0254, FOOT: 0.3048 } as Record<string, number>)[conv[1]!.toUpperCase()] ?? 1e-3;
  }
  return 1e-3;
}

