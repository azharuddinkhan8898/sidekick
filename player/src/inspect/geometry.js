// The replay is a frame scaled to fit its pane (ReplayPane): `fit` is { scale, left, top, width, height },
// the scale and the frame's offset in the pane, and the frame's own (unscaled) size. Plan 15b Task 6.

// A pointer position → a point in the replayed page, or null outside the frame.
export function toFramePoint(clientX, clientY, paneRect, fit) {
  if (!fit || !(fit.scale > 0)) return null
  const x = (clientX - paneRect.left - fit.left) / fit.scale
  const y = (clientY - paneRect.top - fit.top) / fit.scale
  if (x < 0 || y < 0 || x > fit.width || y > fit.height) return null
  return { x, y }
}

// A rect in the replayed page → the box to draw over it in the pane.
export function toPaneBox(rect, fit) {
  return {
    left: fit.left + rect.left * fit.scale,
    top: fit.top + rect.top * fit.scale,
    width: rect.width * fit.scale,
    height: rect.height * fit.scale
  }
}
