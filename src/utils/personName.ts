const TITLES = new Set(["mr", "mrs", "miss", "ms", "dr", "rev"]);

// "OWUSU-ANSAH, Ama" → owusu, ansah, ama.
function words(name: string): Set<string> {
  const plain = name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return new Set((plain.match(/\p{L}+/gu) ?? []).filter((word) => !TITLES.has(word)));
}

// Whether two names are plainly the same person's: every word of the shorter one is in the other, whatever the order,
// capitals, accents or middle names. One word in common is never enough. When in doubt it's no.
export function isSameName(a: string, b: string): boolean {
  const [shorter, longer] = [words(a), words(b)].sort((x, y) => x.size - y.size);
  return shorter!.size >= 2 && [...shorter!].every((word) => longer!.has(word));
}
