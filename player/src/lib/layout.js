// The side list's width and the bottom tabs' height (Plan 15b ruling 8): dragged by the user, clamped to the
// window, and remembered in this browser. `null` means the default.
export const LAYOUT_KEY = 'sidekick-player:layout'
export const SIDE_DEFAULT_PX = 320
export const SIDE_MIN_PX = 240
export const SIDE_MAX_FRACTION = 0.6
export const BOTTOM_DEFAULT_FRACTION = 0.38
export const BOTTOM_MIN_PX = 160
export const BOTTOM_MAX_FRACTION = 0.7

const clamp = (px, min, max) => Math.round(Math.max(min, Math.min(max, px)))

export function clampSide(px, width) {
  return clamp(px, SIDE_MIN_PX, Math.max(SIDE_MIN_PX, Math.round(width * SIDE_MAX_FRACTION)))
}

export function clampBottom(px, height) {
  return clamp(px, BOTTOM_MIN_PX, Math.max(BOTTOM_MIN_PX, Math.round(height * BOTTOM_MAX_FRACTION)))
}

const sizeOf = (value) => (Number.isFinite(value) && value > 0 ? value : null)

// Storage can be missing or throw (a private window, blocked site data): the defaults then apply.
export function readLayout(storage) {
  try {
    const value = JSON.parse(storage.getItem(LAYOUT_KEY))
    if (value && typeof value === 'object') return { side: sizeOf(value.side), bottom: sizeOf(value.bottom) }
  } catch { /* the defaults */ }
  return { side: null, bottom: null }
}

export function writeLayout(storage, layout) {
  try {
    storage.setItem(LAYOUT_KEY, JSON.stringify({ side: layout.side, bottom: layout.bottom }))
  } catch { /* not remembered this time */ }
}
