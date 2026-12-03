// plugins/sidekick/bridge/values.js
// Reading a value out of a response body, and reading a number out of page text.
//
// Pure, and shared by the three readers of a recording's variables: server.js validates a capture's
// field path with parsePath, replay-exec.js reads it with readPath, and export.js emits skPath and
// skNumber, which mirror these two exactly (export.test.js runs both on one table of cases).
'use strict'

// A body is the app's JSON, but the path is typed in a panel and stored in a file someone may share:
// a path that walks into the prototype chain is refused rather than read.
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor'])
const FIRST = /^(?:([^.[\]]+)|\[(\d+)\])/
const NEXT = /^(?:\.([^.[\]]+)|\[(\d+)\])/

// `data.todoDetails[0].isArchived` → ['data', 'todoDetails', 0, 'isArchived']; null when malformed.
// A control character or a line separator is refused too: a path is written into exported code (a string
// literal, and a for-each's comment line), where U+2028 would end a comment (final review, Plan 11).
const UNSAFE = /[\u0000-\u001f\u007f\u2028\u2029]/

function parsePath(path) {
  let rest = String(path == null ? '' : path)
  if (!rest || UNSAFE.test(rest)) return null
  const out = []
  let pattern = FIRST
  while (rest) {
    const m = pattern.exec(rest)
    if (!m) return null
    if (m[1] !== undefined) {
      if (FORBIDDEN.has(m[1])) return null
      out.push(m[1])
    } else {
      out.push(Number(m[2]))
    }
    rest = rest.slice(m[0].length)
    pattern = NEXT
  }
  return out
}

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

// `found` is false when any segment is absent. A present null is found, with the value null: "the
// backend said null" and "the backend said nothing" are different answers (Plan 10 ruling 3).
function readPath(obj, path) {
  const segments = parsePath(path)
  if (!segments) return { found: false, value: undefined }
  let current = obj
  for (const segment of segments) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment >= current.length) return { found: false, value: undefined }
    } else if (current === null || typeof current !== 'object' || Array.isArray(current) || !own(current, segment)) {
      return { found: false, value: undefined }
    }
    current = current[segment]
  }
  return { found: true, value: current }
}

const isMissing = (value) => value === undefined || value === null

// The first number in a piece of page text, in either common convention: "$34.00", "34,00 €",
// "$1,234.56", "1 234,56 €" (a no-break or narrow no-break space as the thousands mark). When a string
// holds both marks, the last one is the decimal mark. When it holds one kind only, that mark is decimal
// if one or two digits follow its last use, and thousands otherwise — so "1,234" and "1.234" are 1234.
function parseNumber(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? input : null
  if (typeof input !== 'string') return null
  // A space is a thousands mark only before exactly three digits ("1 234,56 €"); any other space ends
  // the number, so "$34.00 30 days" is 34, never 340030.
  const m = /-?\d{1,3}(?:[\s\u00a0\u202f]\d{3})+(?!\d)(?:[.,]\d+)?|-?\d[\d.,]*/.exec(input)
  if (!m) return null
  let s = m[0].replace(/[\s\u00a0\u202f]/g, '').replace(/[.,]+$/, '')
  const comma = s.lastIndexOf(',')
  const dot = s.lastIndexOf('.')
  if (comma >= 0 && dot >= 0) {
    const decimal = comma > dot ? ',' : '.'
    const thousands = decimal === ',' ? '.' : ','
    s = s.split(thousands).join('').replace(decimal, '.')
  } else if (comma >= 0 || dot >= 0) {
    const mark = comma >= 0 ? ',' : '.'
    const last = s.lastIndexOf(mark)
    const tail = s.length - last - 1
    if (tail >= 1 && tail <= 2) {
      s = `${s.slice(0, last).split(mark).join('')}.${s.slice(last + 1)}`
    } else {
      s = s.split(mark).join('')
    }
  }
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

module.exports = { parsePath, readPath, parseNumber, isMissing }
