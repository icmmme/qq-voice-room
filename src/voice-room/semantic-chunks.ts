/** Lossless UTF-16 bounded semantic chunker for QQ forward cards and long replies. */
export function semanticChunks(text: string, limit = 450): string[] {
  if (!Number.isInteger(limit) || limit < 2) throw new Error("invalid node limit");
  if (!text) return [];

  const protectedRanges: Array<[number, number]> = [];
  // Balanced inline Markdown links, including escaped parentheses.
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "[" || (start > 0 && text[start - 1] === "\\")) continue;
    let end = start + 1;
    let brackets = 1;
    for (; end < text.length && brackets; end++) {
      if (text[end] === "\\") {
        end++;
        continue;
      }
      if (text[end] === "[") brackets++;
      if (text[end] === "]") brackets--;
    }
    if (brackets || text[end] !== "(") continue;
    let depth = 1;
    end++;
    for (; end < text.length && depth; end++) {
      if (text[end] === "\\") {
        end++;
        continue;
      }
      if (text[end] === "(") depth++;
      if (text[end] === ")") depth--;
    }
    if (!depth) {
      protectedRanges.push([start > 0 && text[start - 1] === "!" ? start - 1 : start, end]);
      start = end - 1;
    }
  }

  for (const match of text.matchAll(/(?:https?:\/\/|www\.)[^\s<>]+/gi)) {
    const idx = match.index ?? 0;
    if (!protectedRanges.some(([a, b]) => idx >= a && idx < b)) {
      protectedRanges.push([idx, idx + match[0].length]);
    }
  }
  protectedRanges.sort((a, b) => a[0] - b[0]);

  const safe = (p: number) =>
    !(p > 0 && /[\uD800-\uDBFF]/.test(text[p - 1]!) && /[\uDC00-\uDFFF]/.test(text[p] ?? ""))
    && !(text[p - 1] === "\r" && text[p] === "\n")
    && !protectedRanges.some(([a, b]) => a < p && p < b);

  const boundaries = new Map<number, number>();
  const add = (p: number, score: number) => {
    if (safe(p)) boundaries.set(p, Math.max(score, boundaries.get(p) ?? 0));
  };

  const lines = [...text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)].filter(m => m[0]);
  const heading = (s: string) =>
    /^(?:#{1,6}\s+|[一二三四五六七八九十百]+[、．.]|第[一二三四五六七八九十百\d]+[章节部分]|(?:总结|小结|结语|前言)[：:]|[【\[]?\d{1,2}:\d{2}(?::\d{2})?(?:[】\]]|\s))/.test(s.trim());
  const item = (s: string) => /^\s*(?:[-+*•]\s+|\d+[.)、]\s*)/.test(s);

  for (const line of lines) {
    const start = line.index ?? 0;
    const end = start + line[0].length;
    add(end, 2);
    if (!line[0].trim()) add(end, 4);
    if (heading(line[0])) add(start, 5);
    if (item(line[0])) add(start, 3);
  }

  const lineBoundaries = new Map(boundaries);

  for (let i = 0; i < lines.length; i++) {
    if (!item(lines[i]![0])) continue;
    const start = lines[i]!.index ?? 0;
    let j = i + 1;
    while (j < lines.length && (item(lines[j]![0]) || /^\s+\S/.test(lines[j]![0]))) j++;
    const end = (lines[j - 1]!.index ?? 0) + lines[j - 1]![0].length;
    add(start, 4);
    add(end, 4);
    for (let k = i; k < j; k++) {
      if (!item(lines[k]![0])) continue;
      let next = k + 1;
      while (next < j && !item(lines[next]![0])) next++;
      const a = lines[k]!.index ?? 0;
      const b = next < j ? (lines[next]!.index ?? 0) : end;
      if (b - a <= limit) {
        for (const p of boundaries.keys()) if (a < p && p < b) boundaries.delete(p);
      }
    }
    if (end - start <= limit) {
      for (const p of boundaries.keys()) if (start < p && p < end) boundaries.delete(p);
    }
    i = j - 1;
  }

  const titleRanges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!heading(lines[i]![0])) continue;
    let j = i + 1;
    while (j < lines.length && (!lines[j]![0].trim() || heading(lines[j]![0]))) j++;
    if (j < lines.length) {
      const a = lines[i]!.index ?? 0;
      const body = lines[j]!.index ?? 0;
      titleRanges.push([a, body]);
      for (const p of boundaries.keys()) if (a < p && p <= body) boundaries.delete(p);
    }
  }

  const sentence: number[] = [];
  const whitespace: number[] = [];
  for (const m of text.matchAll(/[。！？!?；;](?:[”’」』"']*)|\.(?=\s|$)/g)) {
    const pos = (m.index ?? 0) + m[0].length;
    if (safe(pos)) sentence.push(pos);
  }
  for (const m of text.matchAll(/\s+/g)) {
    const pos = (m.index ?? 0) + m[0].length;
    if (safe(pos)) whitespace.push(pos);
  }

  const allowed = (p: number) => !titleRanges.some(([a, b]) => a < p && p <= b);
  const out: string[] = [];
  let start = 0;

  while (start < text.length) {
    const max = Math.min(start + limit, text.length);
    let end = 0;
    let best = 0;
    if (max === text.length) {
      end = max;
    } else {
      for (const [p, score] of boundaries) {
        if (p > start && p <= max && allowed(p) && (score > best || (score === best && p > end))) {
          end = p;
          best = score;
        }
      }
      if (!end) {
        for (const candidates of [sentence, whitespace]) {
          for (const p of candidates) if (p > start && p <= max && allowed(p)) end = p;
          if (end) break;
        }
      }
      if (!end) {
        end = max;
        while (end > start && (!safe(end) || !allowed(end))) end--;
      }
    }

    if (end <= start) {
      best = 0;
      end = 0;
      for (const [p, score] of lineBoundaries) {
        if (p > start && p <= max && (score > best || (score === best && p > end))) {
          end = p;
          best = score;
        }
      }
      if (!end) {
        for (const candidates of [sentence, whitespace]) {
          for (const p of candidates) if (p > start && p <= max) end = p;
          if (end) break;
        }
      }
      if (!end) {
        end = max;
        while (end > start && !safe(end)) end--;
      }
    }

    // If an indivisible URL or Markdown link spans beyond `limit`, keep it intact as its own chunk.
    if (end <= start) {
      const blocking = protectedRanges.find(([a, b]) => a <= start && start < b);
      if (blocking) {
        end = blocking[1];
      } else {
        const nextRange = protectedRanges.find(([a]) => a > start && a < max);
        end = nextRange ? nextRange[0] : max;
        if (end <= start) end = max;
      }
    }

    const piece = text.slice(start, end).trim();
    if (piece) out.push(piece);
    start = end;
    while (start < text.length && /\s/.test(text[start]!) && text[start] !== "\n") {
      // Skip only leading spaces when the chunk boundary landed inside whitespace.
      if (start > 0 && /\s/.test(text[start - 1]!)) start++;
      else break;
    }
  }

  return out;
}
