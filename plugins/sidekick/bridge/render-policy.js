// plugins/sidekick/bridge/render-policy.js
// Everything tunable about how much page context reaches the agent, in one place.
//
// The split that makes this file possible: the panel captures generously and sends everything it
// cheaply can; the bridge decides what to *render*. So retuning what the agent sees is an edit here
// — not an extension change, a manifest bump and a browser relaunch.
//
// Two independent kinds of limit, three orders of magnitude apart, and conflating them is the bug
// this design exists to avoid:
//   - the extension's own caps protect the 2MB HTTP body (~700k tokens if it ever reached a prompt)
//   - BUDGET/CLAMP below protect the agent's context window (~150-350 tokens per message)
//
// Rendering order lives in element-context.js as ordinary code, because each field formats
// differently. What lives here is what you would actually want to change: the numbers, the style
// lists, and the rules that decide when evidence rides along instead of waiting to be pulled.
'use strict'

// Characters, not tokens — markup and CSS run about 3 chars/token, prose about 4.
const BUDGET = {
  element: 600, // one element's rendered block
  elementBonus: 400, // extra allowance when a gate or route pushes evidence into that block
  message: 2500, // all elements together
  messageMax: 4000 // hard ceiling; past this, remaining elements render as one-liners
}

const CLAMP = {
  pageValue: 200, // any single line of page context
  text: 160, // element text — enough to confirm the right node was picked
  propsInline: 240,
  propsPushed: 600, // when a route asks for props
  styleValue: 60,
  stylesBlock: 300,
  html: 800, // only rendered when there is no source pointer to read instead
  consoleLines: 5,
  networkLines: 5,
  trail: 5,
  routerInline: 200 // the inline route-state line; the full object is a pull
}

// Pulls are opt-in, so they can afford to be generous — that is the whole point of the pull channel.
const PULL = {
  max: 8000, // any single section
  html: 4000,
  // `contexts` gets its own, because it is structurally wider than any other section rather than
  // occasionally large: probe.js may send 25 providers × 20 keys, and every key is printed twice —
  // once in `keys`, once in `shapes`. A typical signed-in page (15 providers × 8 keys) already
  // measures ~8.4k, so the generic budget truncated the common case, not the pathological one.
  // Not raised far enough to hold the 25 × 20 maximum whole: past this the section is dropping whole
  // providers from the leaf end, which is the end worth losing.
  contexts: 16000,
  propsDepth: 4,
  propsArray: 25
}

// ---- what rides along uninvited ---------------------------------------------------------------
//
// An agent that has to know to ask will sometimes not ask, and will then answer confidently from
// partial evidence. That failure is silent, which makes it worse than the round trip it saves. So
// when the capture itself says something is anomalous, the evidence is pushed rather than offered.

const GATES = [
  {
    name: 'invisible-element',
    // Deliberately not `!visible`: in the absence of a verdict we must not claim one.
    when: (el) => Boolean(el && el.visibility && el.visibility.visible === false),
    push: ['styles'],
    why: 'the styles are the answer when the element is not showing'
  },
  {
    name: 'no-source-pointer',
    when: (el) => !el || !el.react || !el.react.source,
    push: ['html'],
    why: 'with no file:line to read, the markup is the only way to locate anything'
  }
]

// The user's own words are the cheapest relevance signal available, and they are already in the
// payload. Crude on purpose: the failure mode is a little too much or too little context, with the
// pull channel still behind it.
const ROUTES = [
  {
    name: 'layout',
    when: /align|spacing|padding|margin|overlap|cut ?off|too (big|small|wide|narrow)|position|font|colou?r|responsive|mobile|layout|css|style|width|height|scroll/i,
    push: ['styles']
  },
  {
    name: 'copy',
    when: /copy|wording|translat|language|locale|label|typo|text (is|says)/i,
    push: ['props'] // CMS-driven copy arrives as props
  },
  {
    name: 'failure',
    when: /error|blank|empty|not load|doesn'?t load|does not load|500|failed|failing|broken|spinner|stuck/i,
    push: ['console', 'network']
  },
  {
    name: 'interaction',
    when: /click|clicking|nothing happens|disabled|greyed|grayed|can'?t (tap|press|click|select)/i,
    push: ['styles', 'props'] // pointer-events and disabled state live across both
  }
]

// Union of everything that should be pushed for one message/element pair.
function pushesFor({ text = '', element = null } = {}) {
  const pushes = new Set()
  for (const route of ROUTES) {
    if (route.when.test(text)) for (const p of route.push) pushes.add(p)
  }
  if (element) {
    for (const gate of GATES) {
      if (gate.when(element)) for (const p of gate.push) pushes.add(p)
    }
  }
  return pushes
}

// ---- computed styles --------------------------------------------------------------------------
//
// getComputedStyle resolves values, which is what makes it useful and also what makes it dangerous:
// `background-image` comes back as a full data: URI, `grid-template-columns` as a per-column pixel
// list. Ordered by how often it is the answer.

const STYLE_FIELDS = [
  'display', 'position', 'top', 'right', 'bottom', 'left', 'z-index',
  'width', 'height', 'max-width', 'min-height',
  'margin', 'padding', 'box-sizing',
  'color', 'background-color', 'background-image', 'opacity', 'visibility',
  'font-size', 'font-weight', 'line-height', 'text-align', 'font-family',
  'border', 'border-radius', 'box-shadow',
  'overflow', 'overflow-x', 'overflow-y', 'white-space', 'text-overflow',
  'transform', 'transition', 'pointer-events', 'cursor', 'float'
]

// Values that mean "nobody set this". Dropping them is what turns 38 properties into 6.
const STYLE_NOISE = {
  position: ['static'],
  top: ['auto'], right: ['auto'], bottom: ['auto'], left: ['auto'],
  'z-index': ['auto'],
  'max-width': ['none'], 'min-height': ['auto', '0px'],
  margin: ['0px'], padding: ['0px'],
  'box-sizing': ['content-box'],
  'background-color': ['rgba(0, 0, 0, 0)', 'transparent'],
  'background-image': ['none'],
  opacity: ['1'],
  visibility: ['visible'],
  'text-align': ['start'],
  border: ['0px none', 'medium none'],
  'border-radius': ['0px'],
  'box-shadow': ['none'],
  overflow: ['visible'], 'overflow-x': ['visible'], 'overflow-y': ['visible'],
  'white-space': ['normal'],
  'text-overflow': ['clip'],
  transform: ['none'],
  transition: ['all 0s ease 0s', 'none 0s ease 0s'],
  'pointer-events': ['auto'],
  cursor: ['auto'],
  float: ['none']
}

// Only meaningful under the matching display mode; otherwise pure noise.
const STYLE_GROUPS = [
  { when: /flex/, fields: ['flex-direction', 'align-items', 'justify-content', 'flex-wrap', 'gap', 'flex'] },
  { when: /grid/, fields: ['grid-template-columns', 'grid-template-rows', 'gap', 'align-items', 'justify-content'] }
]

const isNoise = (prop, value) => (STYLE_NOISE[prop] || []).includes(String(value).trim())

// Which properties to render for an element, given the display mode it actually resolved to.
function styleFieldsFor(display = '') {
  const extra = STYLE_GROUPS.filter((g) => g.when.test(display)).flatMap((g) => g.fields)
  return [...STYLE_FIELDS, ...extra.filter((f) => !STYLE_FIELDS.includes(f))]
}

module.exports = {
  BUDGET, CLAMP, PULL, GATES, ROUTES, pushesFor,
  STYLE_FIELDS, STYLE_NOISE, STYLE_GROUPS, isNoise, styleFieldsFor
}
