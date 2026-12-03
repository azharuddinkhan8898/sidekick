// rrweb's Replayer adapts every stylesheet it rebuilds with postcss (adaptCssForReplay), and its hover plugin
// is quadratic in the number of rules: a 400,000-rule sheet blocks the tab for ~10 s, and a large app's 38 MB
// Tailwind sheet is in that class (Plan 15, found by the long-export test). The Replayer caches the result by
// the sheet's exact text, so each restored sheet goes into that cache first, adapted the cheap way: the media
// feature rewrite only. The cost: `:hover` rules don't show their hover state in the replay of big sheets.
const DEVICE_FEATURE = /(max|min)-device-(width|height)/g
const SPLIT = '/* rr_split */'

export function adaptQuickly(text) {
  return text.replace(DEVICE_FEATURE, '$1-$2')
}

export function primeCssCache(replayer, texts) {
  const cache = replayer && replayer.cache && replayer.cache.stylesWithHoverClass
  if (!(cache instanceof Map)) return
  for (const text of texts) {
    // A <style> with several text nodes is adapted by rrweb as its text without the split markers.
    for (const key of new Set([text, text.split(SPLIT).join('')])) if (!cache.has(key)) cache.set(key, adaptQuickly(key))
  }
}
