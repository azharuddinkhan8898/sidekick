// Times, durations and sizes as the player shows them.
const pad = (n, w = 2) => String(n).padStart(w, '0')

export function fmtOffset(ms) {
  const t = Math.max(0, Math.floor(Number(ms) || 0))
  const h = Math.floor(t / 3600000)
  const m = Math.floor((t % 3600000) / 60000)
  const s = Math.floor((t % 60000) / 1000)
  const rest = `${pad(m)}:${pad(s)}.${pad(t % 1000, 3)}`
  return h ? `${h}:${rest}` : rest
}

export function fmtClock(ts) {
  const d = new Date(ts)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

// As bridge/bundle-summary.js `duration` writes it.
export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown'
  if (ms < 60000) return `${Math.round(ms / 100) / 10} s`
  return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`
}

export function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1000) return `${n} B`
  if (n < 1000 * 1000) return `${Math.round(n / 100) / 10} kB`
  return `${Math.round(n / 100000) / 10} MB`
}
