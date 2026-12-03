import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { CopyForAIButton } from './CopyForAIButton'
import { elementMarkdown } from '@/inspect/for-ai'
import { isBlocked, labelOf, selectorOf } from '@/inspect/pick'
import { ancestorsOf, boxOf, childrenOf, computedOf } from '@/inspect/tree'

const MAX_TEXT_CHARS = 80
const winOf = (el) => (el.ownerDocument && el.ownerDocument.defaultView) || window

function rowLabel(node) {
  if (node.nodeType === 9) return '#document'
  if (node.nodeType === 11) return '#shadow-root'
  if (node.nodeType === 3) return '#text'
  return labelOf(node)
}

const MAX_VALUE_CHARS = 80

// Highlighted the way DevTools does it: tag, attribute name, attribute value; CSS property and value.
// Whole class names, so Tailwind finds them in the source.
export const SYN_CLASS = {
  tag: 'text-syn-tag',
  attr: 'text-syn-attr',
  value: 'text-syn-value',
  text: 'text-syn-text',
  prop: 'text-syn-prop',
  'css-value': 'text-syn-css-value',
  punct: 'text-syn-punct'
}
const Syn = ({ kind, children }) => <span data-syn={kind} className={SYN_CLASS[kind]}>{children}</span>

function RowText({ node }) {
  if (node.nodeType === 9) return <span className="text-muted-foreground">#document</span>
  if (node.nodeType === 11) return <span className="text-muted-foreground">#shadow-root</span>
  if (node.nodeType === 3) {
    // Cut first: a <style>'s text can be tens of MB (a large app's dev Tailwind build).
    const text = node.textContent.slice(0, MAX_TEXT_CHARS * 4).trim().replace(/\s+/g, ' ')
    return <Syn kind="text">{`"${text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text}"`}</Syn>
  }
  const tag = node.tagName.toLowerCase()
  return (
    <span>
      <Syn kind="punct">&lt;</Syn>
      <Syn kind="tag">{tag}</Syn>
      {[...node.attributes].map((a) => (
        <span key={a.name}>
          {' '}
          <Syn kind="attr">{a.name}</Syn>
          <Syn kind="punct">=</Syn>
          <Syn kind="value">{`"${a.value.length > MAX_VALUE_CHARS ? `${a.value.slice(0, MAX_VALUE_CHARS)}…` : a.value}"`}</Syn>
        </span>
      ))}
      <Syn kind="punct">&gt;</Syn>
    </span>
  )
}

// A picked row scrolls to the middle of the tree unless it's already in view (a row clicked in the tree is).
export function needsReveal(row, box) {
  if (!(box.height > 0)) return true
  return row.top < box.top || row.bottom > box.bottom
}

function reveal(row) {
  if (!row) return
  const scroller = row.closest('[data-tree-scroll]')
  if (scroller && !needsReveal(row.getBoundingClientRect(), scroller.getBoundingClientRect())) return
  row.scrollIntoView({ block: 'center' })
}

function TreeNode({ node, depth, ctx }) {
  const open = ctx.open.has(node)
  const kids = node.nodeType === 3 ? [] : childrenOf(node)
  const element = node.nodeType === 1
  const selected = node === ctx.selected
  const rowRef = useRef(null)
  useEffect(() => { if (selected) reveal(rowRef.current) }, [selected])
  return (
    <li role="none">
      <div
        ref={rowRef}
        role="treeitem"
        aria-selected={selected}
        aria-expanded={kids.length ? open : undefined}
        data-label={rowLabel(node)}
        className={`flex cursor-default items-center gap-1 whitespace-nowrap py-px pr-2 font-mono text-xs hover:bg-muted ${selected ? 'bg-action/15' : ''}`}
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
        onMouseEnter={() => { if (element) ctx.onHover(node) }}
        onMouseLeave={() => { if (element) ctx.onHover(null) }}
        onClick={() => { if (element) ctx.onSelect(node) }}
      >
        {kids.length ? (
          <button
            type="button"
            aria-label={open ? 'Collapse' : 'Expand'}
            className="text-muted-foreground"
            onClick={(e) => { e.stopPropagation(); ctx.toggle(node) }}
          >
            {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          </button>
        ) : <span className="inline-block w-3" />}
        <RowText node={node} />
      </div>
      {open && kids.length ? (
        <ul role="group">
          {kids.map((kid, i) => <TreeNode key={i} node={kid} depth={depth + 1} ctx={ctx} />)}
        </ul>
      ) : null}
    </li>
  )
}

// The replayed DOM, lazy: a node's children render only when it's open. <html> and <body> open as in
// DevTools (again after a rebuild replaces them), and so do the selection's ancestors.
function Tree({ rootDoc, selected, version, onSelect, onHover }) {
  const [open, setOpen] = useState(() => new Set())
  const html = rootDoc.documentElement
  const body = rootDoc.body
  useEffect(() => {
    setOpen((prev) => {
      if ((!html || prev.has(html)) && (!body || prev.has(body))) return prev
      const next = new Set(prev)
      if (html) next.add(html)
      if (body) next.add(body)
      return next
    })
  }, [html, body, version])
  useEffect(() => {
    if (!selected) return
    setOpen((prev) => {
      const next = new Set(prev)
      for (const node of ancestorsOf(selected, rootDoc)) next.add(node)
      return next
    })
  }, [selected, rootDoc])
  const toggle = (node) => setOpen((prev) => {
    const next = new Set(prev)
    if (next.has(node)) next.delete(node)
    else next.add(node)
    return next
  })
  const ctx = { open, selected, onSelect, onHover, toggle }
  return (
    <ul role="tree" aria-label="Elements" className="py-1">
      {childrenOf(rootDoc).map((node, i) => <TreeNode key={i} node={node} depth={0} ctx={ctx} />)}
    </ul>
  )
}

function copy(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(() => {})
}

// What the details show, read once while paused (final review I2): during playback the tab shows this,
// never the live node, which rrweb may restyle or remove under it.
function snapshotOf(replayer, el) {
  const win = winOf(el)
  const r = el.getBoundingClientRect()
  const mirror = replayer && replayer.getMirror ? replayer.getMirror() : null
  return {
    el,
    win,
    blocked: isBlocked(el) ? `${el.getAttribute('data-sk-blocked')} (blocked)` : '',
    selector: selectorOf(el),
    size: `${Math.round(r.width)} × ${Math.round(r.height)}`,
    id: mirror ? mirror.getId(el) : -1,
    attrs: [...el.attributes].map((a) => [a.name, a.value]),
    box: boxOf(win, el),
    computed: computedOf(win, el)
  }
}

const CssLine = ({ prop, value }) => (
  <li className="break-words"><Syn kind="prop">{prop}</Syn><Syn kind="punct">: </Syn><Syn kind="css-value">{value}</Syn></li>
)

function Details({ exp, ts, snap }) {
  const [filter, setFilter] = useState('')
  const want = filter.trim().toLowerCase()
  const computed = want ? snap.computed.filter(([p, v]) => p.toLowerCase().includes(want) || String(v).toLowerCase().includes(want)) : snap.computed
  return (
    <div data-testid="el-details" className="space-y-3 p-3 text-xs">
      {snap.blocked ? <p className="text-muted-foreground">{snap.blocked}</p> : null}
      <div className="space-y-1">
        <div className="text-muted-foreground">selector (in this replay)</div>
        <div className="flex items-start gap-2">
          <code data-testid="el-selector" className="min-w-0 flex-1 break-all font-mono">{snap.selector}</code>
          <Button size="xs" variant="outline" onClick={() => copy(snap.selector)}>Copy selector</Button>
        </div>
      </div>
      <div className="flex gap-4">
        <span>size <span data-testid="el-size" className="font-mono">{snap.size}</span></span>
        {snap.id >= 0 ? <span>rrweb id <span className="font-mono">{snap.id}</span></span> : null}
        <CopyForAIButton exp={exp} text={() => elementMarkdown({ exp, ts, el: snap.el, win: snap.win })} />
      </div>
      {snap.attrs.length ? (
        <div>
          <div className="mb-1 text-muted-foreground">attributes</div>
          <dl data-testid="el-attrs" className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 font-mono">
            {snap.attrs.map(([name, value]) => (
              <div key={name} data-attr={name} className="contents">
                <dt><Syn kind="attr">{name}</Syn></dt>
                <dd className="min-w-0 break-words"><Syn kind="value">{value}</Syn></dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
      <div>
        <div className="mb-1 text-muted-foreground">box</div>
        <ul data-testid="el-box" className="space-y-0.5 font-mono">
          {snap.box.map(([prop, value]) => <CssLine key={prop} prop={prop} value={value} />)}
        </ul>
      </div>
      <div>
        <div className="mb-1 text-muted-foreground">computed</div>
        <Input aria-label="Filter computed styles" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} className="mb-1 h-7 text-xs" />
        <ul className="space-y-0.5 font-mono">
          {computed.map(([prop, value]) => <CssLine key={prop} prop={prop} value={value} />)}
        </ul>
      </div>
    </div>
  )
}

// The Elements tab (Plan 15b rulings 11–12). The tree is always there, read from the replayed page at each
// pause and seek (the user's feedback, 2026-10-21). While playing it keeps the last paused view: the details
// are a snapshot, and the tree isn't re-rendered (its element is reused until the next pause or seek).
export function ElementsPanel({ exp, replayer, ts, playing, picked, el, version, onSelect, onHover }) {
  const view = useRef({ picked: false, el: null, ts })
  if (!playing) view.current = { picked, el: el && el.isConnected !== false ? el : null, ts }
  const shown = view.current
  const rootDoc = replayer && replayer.iframe ? replayer.iframe.contentDocument : null
  const snap = useMemo(() => (shown.el ? snapshotOf(replayer, shown.el) : null), [replayer, shown.el, version])
  const tree = useMemo(
    () => (rootDoc ? <Tree rootDoc={rootDoc} selected={shown.el} version={version} onSelect={onSelect} onHover={onHover} /> : null),
    [rootDoc, shown.el, version]
  )
  const hint = (text) => <p className="p-3 text-sm text-muted-foreground">{text}</p>
  let details
  if (snap) details = <Details exp={exp} ts={shown.ts} snap={snap} />
  else if (shown.picked) details = hint("That element isn't on the page at this time.")
  else details = hint('Pick an element with Inspect (left of play), or click one in the tree.')
  return (
    <div data-testid="elements" className="flex h-full flex-col">
      {playing ? <div className="border-b px-3 py-1 text-xs text-muted-foreground">Updates when paused.</div> : null}
      {tree ? (
        <div className="flex min-h-0 flex-1">
          <div data-tree-scroll className="min-w-0 flex-1 overflow-auto border-r">{tree}</div>
          <div className="w-96 shrink-0 overflow-auto">{details}</div>
        </div>
      ) : details}
    </div>
  )
}
