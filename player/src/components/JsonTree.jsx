import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'

const isBranch = (v) => v !== null && typeof v === 'object'
const summary = (v) => (Array.isArray(v) ? `[${v.length}]` : `{${Object.keys(v).length}}`)
const leaf = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v))

// A collapsible view of a JSON value: the root's keys are listed, every object or array under them opens
// on click.
export function JsonTree({ value }) {
  if (!isBranch(value)) return <span className="font-mono text-xs">{leaf(value)}</span>
  return (
    <ul className="font-mono text-xs">
      {Object.entries(value).map(([k, v]) => <Node key={k} name={k} value={v} />)}
    </ul>
  )
}

function Node({ name, value }) {
  const [open, setOpen] = useState(false)
  if (!isBranch(value)) {
    return (
      <li className="pl-4 break-all">
        <span className="text-muted-foreground">{name}: </span>
        {leaf(value)}
      </li>
    )
  }
  return (
    <li>
      <button type="button" aria-expanded={open} className="flex items-center gap-0.5 hover:underline" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        <span>{name}</span>
        <span className="text-muted-foreground"> {summary(value)}</span>
      </button>
      {open ? (
        <ul className="pl-4">
          {Object.entries(value).map(([k, v]) => <Node key={k} name={k} value={v} />)}
        </ul>
      ) : null}
    </li>
  )
}
