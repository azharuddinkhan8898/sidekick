// plugins/sidekick/bridge/pairing.js
// Pairing a repeated list on the page (board cards) with an array from an API response (`boards[]`), for a
// "for each" check (spec §7, V7–V9), and — Plan 12 — by a field ↔ an attribute of the card element.
//
// Pure, and the one implementation of the rule, read three ways: the bridge suggests a field while
// recording (suggest), replay pairs the cards it found (pair), and export.js emits skPair, which mirrors
// pair() exactly (export.test.js runs both on one table of cases).
//
// A card pairs with an item when the item's value for the field appears in the card's text, ignoring
// case and spacing, on word boundaries: "34" is in "$34.00" but not in "$134" (spec §7.2). An item with
// no card is ignored (V8); a card with no item, with two, or sharing its item with another card fails (V9).
//
// Three modes: by a field in the card's text, by a field ↔ a card attribute (`{ field, attr }`: the
// caller passes one attribute value per card instead of one text, and the rule is the same), by position.
'use strict'
const { parsePath, readPath } = require('./values')

const MAX_CARDS = 200
const MAX_CARD_TEXT = 2000
const MAX_FIELDS = 30
const MAX_CARD_ATTRS = 12
const MAX_ATTR_VALUE = 200
const MAX_PAIR_ATTRS = 6
// `id`, or a data-* name with no `:` (the panel's option value splits on colons), never Sidekick's own
// data-dc-* stamps, which change on every run.
const PAIR_ATTR = /^data-[a-z0-9][a-z0-9_.-]{0,62}$/

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function normaliseText(text) {
  return String(text == null ? '' : text).normalize('NFKC').toLowerCase().replace(/[\s  ]+/g, ' ').trim()
}

// The text a value pairs on, or null: only non-empty strings and finite numbers identify anything.
function pairValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  if (typeof value !== 'string') return null
  const text = normaliseText(value)
  return text || null
}

// Both sides already normalised.
const patternFor = (value) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(value)}(?![\\p{L}\\p{N}])`, 'u')
const has = (text, value) => patternFor(value).test(text)

function textHas(cardText, value) {
  const v = pairValue(value)
  return v === null ? false : has(normaliseText(cardText), v)
}

function describePairBy(pairBy) {
  if (pairBy && pairBy.position) return 'by position'
  const field = (pairBy && pairBy.field) || '?'
  return pairBy && pairBy.attr ? `by ${field} ↔ card ${pairBy.attr}` : `by ${field}`
}

function isPairAttr(name) {
  if (typeof name !== 'string') return false
  return name === 'id' || (PAIR_ATTR.test(name) && !name.startsWith('data-dc-'))
}

// The attributes a card can pair on, as the panel sends them: own `id` and data-* only, non-empty, clipped.
function cleanCardAttrs(raw) {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, MAX_CARDS).map((card) => {
    const out = {}
    if (!card || typeof card !== 'object' || Array.isArray(card)) return out
    for (const [name, value] of Object.entries(card)) {
      if (Object.keys(out).length >= MAX_CARD_ATTRS) break
      if (!isPairAttr(name) || typeof value !== 'string' || !value) continue
      out[name] = value.slice(0, MAX_ATTR_VALUE)
    }
    return out
  })
}

// Names on at least half the cards: `id` first, then the most common data-* (ties alphabetical), at most
// MAX_PAIR_ATTRS; returned id first, then alphabetical (plan ruling 4).
function attrCandidates(cardAttrs) {
  const cards = Array.isArray(cardAttrs) ? cardAttrs : []
  if (!cards.length) return []
  const counts = new Map()
  for (const card of cards) {
    for (const [name, value] of Object.entries(card || {})) if (value) counts.set(name, (counts.get(name) || 0) + 1)
  }
  const needed = Math.ceil(cards.length / 2)
  const names = [...counts.keys()].filter((name) => counts.get(name) >= needed)
  const data = names.filter((name) => name !== 'id').sort((a, b) => counts.get(b) - counts.get(a) || (a < b ? -1 : 1))
  const kept = [...(names.includes('id') ? ['id'] : []), ...data].slice(0, MAX_PAIR_ATTRS)
  return [...kept.filter((name) => name === 'id'), ...kept.filter((name) => name !== 'id').sort()]
}

const attrValues = (cardAttrs, attr) => (Array.isArray(cardAttrs) ? cardAttrs : [])
  .map((card) => (card && typeof card[attr] === 'string' ? card[attr] : ''))

function pair(cardTexts, items, pairBy) {
  const all = Array.isArray(cardTexts) ? cardTexts : []
  const list = Array.isArray(items) ? items : []
  const texts = all.slice(0, MAX_CARDS).map((text) => normaliseText(String(text == null ? '' : text).slice(0, MAX_CARD_TEXT)))
  const capped = Math.max(0, all.length - MAX_CARDS)
  let cards
  if (pairBy && pairBy.position) {
    cards = texts.map((_, index) => (index < list.length ? { index, status: 'paired', item: index } : { index, status: 'unmatched' }))
  } else {
    const field = pairBy && pairBy.field
    const values = list.map((item) => {
      const found = readPath(item, field)
      return found.found ? pairValue(found.value) : null
    })
    // One pattern per item value, reused across cards: suggest() scores up to 6 attributes × 30 fields,
    // and a pattern per card × item made that seconds of blocking work (final review, Important 2).
    const patterns = values.map((v) => (v === null ? null : patternFor(v)))
    cards = texts.map((text, index) => {
      const hits = patterns.map((re, j) => (re && re.test(text) ? j : -1)).filter((j) => j >= 0)
      // A match inside a longer match on the same card is that longer one's ("Milk" in "Oat milk").
      const kept = hits.filter((j) => !hits.some((k) => values[k].length > values[j].length && patterns[j].test(values[k])))
      if (!kept.length) return { index, status: 'unmatched' }
      if (kept.length > 1) return { index, status: 'ambiguous', candidates: kept }
      return { index, status: 'paired', item: kept[0] }
    })
    // An item belongs to one card: every card claiming a shared item fails, naming another claimant.
    const byItem = new Map()
    for (const card of cards) if (card.status === 'paired') byItem.set(card.item, [...(byItem.get(card.item) || []), card.index])
    for (const claimants of byItem.values()) {
      if (claimants.length < 2) continue
      for (const index of claimants) {
        cards[index] = { index, status: 'duplicate', item: cards[index].item, other: claimants.find((i) => i !== index) }
      }
    }
  }
  const claimed = new Set(cards.filter((c) => c.item !== undefined).map((c) => c.item))
  const ignored = list.map((_, j) => j).filter((j) => !claimed.has(j))
  return { cards, ignored, capped }
}

function fieldsOf(items) {
  const first = (Array.isArray(items) ? items : []).find((item) => item && typeof item === 'object' && !Array.isArray(item))
  if (!first) return []
  return Object.keys(first)
    .filter((k) => typeof first[k] === 'string' || typeof first[k] === 'number')
    .filter((k) => parsePath(k))
    .slice(0, MAX_FIELDS)
}

// Attribute × field scores first, then text fields; on a full tie the earlier wins, so an attribute beats
// text and `id` beats data-* (plan ruling 5). Names and counts only, never a value.
function suggest(cardTexts, items, fields, cardAttrs = []) {
  const list = Array.isArray(items) ? items : []
  const total = Math.min((cardTexts || []).length, MAX_CARDS)
  const usable = (Array.isArray(fields) ? fields : []).filter((field) => {
    const values = list.map((item) => readPath(item, field)).filter((f) => f.found).map((f) => f.value)
    return !(values.length && values.every((v) => typeof v === 'boolean'))
  })
  const score = (values, pairBy) => {
    const r = pair(values, list, pairBy)
    return {
      ...pairBy,
      paired: r.cards.filter((c) => c.status === 'paired').length,
      ambiguous: r.cards.filter((c) => c.status === 'ambiguous').length
    }
  }
  const scored = [
    ...attrCandidates(cardAttrs).flatMap((attr) => usable.map((field) => score(attrValues(cardAttrs, attr), { field, attr }))),
    ...usable.map((field) => score(cardTexts, { field }))
  ]
  let best = null
  for (const s of scored) {
    if (!best || s.paired > best.paired || (s.paired === best.paired && s.ambiguous < best.ambiguous)) best = s
  }
  if (!best || best.paired === 0) {
    return { best: { by: 'position', paired: Math.min(total, list.length), total }, fields: scored }
  }
  if (best.attr) return { best: { by: 'attr', field: best.field, attr: best.attr, paired: best.paired, total }, fields: scored }
  return { best: { by: 'field', field: best.field, paired: best.paired, total }, fields: scored }
}

module.exports = {
  normaliseText, pairValue, textHas, pair, fieldsOf, suggest, describePairBy,
  isPairAttr, cleanCardAttrs, attrCandidates, attrValues,
  MAX_CARDS, MAX_CARD_TEXT, MAX_CARD_ATTRS, MAX_ATTR_VALUE, MAX_PAIR_ATTRS
}
