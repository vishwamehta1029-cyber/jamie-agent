// Jamie's brain, a page at a time. The whole brain is ~1.5 million characters, too big for any chat.
const PAGE = 15000;
export function brainSlice(md: string, o: { section?: string; search?: string; offset?: number }) {
  const parts = md.split(/^(?=## )/m);
  const sections = parts.filter((p) => p.startsWith("## ")).map((p) => ({ title: p.split("\n")[0].slice(3).trim(), body: p }));
  if (o.search) {
    const words = o.search.toLowerCase().split(/\s+/).filter(Boolean);
    const hits: string[] = [];
    for (const sec of sections)
      for (const line of sec.body.split("\n"))
        if (words.every((w) => line.toLowerCase().includes(w))) {
          hits.push(`[${sec.title}] ${line.length > 400 ? line.slice(0, 399) + "…" : line}`);
          if (hits.length >= 40) return { search: o.search, hits, truncated: true };
        }
    return { search: o.search, hits };
  }
  if (o.section) {
    const sec = sections.find((x) => x.title.toLowerCase() === o.section!.toLowerCase()) ?? sections.find((x) => x.title.toLowerCase().includes(o.section!.toLowerCase()));
    if (!sec) return { error: "no such section", sections: sections.map((x) => x.title) };
    const start = o.offset ?? 0;
    const text = sec.body.slice(start, start + PAGE);
    return { section: sec.title, text, ...(start + PAGE < sec.body.length ? { next_offset: start + PAGE, total_chars: sec.body.length } : {}) };
  }
  return {
    note: "Vishwa reads the whole brain at her /brain link. Ask for one section or search instead of loading everything.",
    sections: sections.map((x) => ({ title: x.title, approx_tokens: Math.round(x.body.length / 3.6) })),
  };
}
