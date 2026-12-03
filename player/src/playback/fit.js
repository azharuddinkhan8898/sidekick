// The replayed page scaled to fit its pane, never enlarged.
export function fitScale(paneW, paneH, viewW, viewH) {
  if (!(paneW > 0 && paneH > 0 && viewW > 0 && viewH > 0)) return 1
  return Math.min(paneW / viewW, paneH / viewH, 1)
}
