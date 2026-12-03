import { JsonTree } from './JsonTree'

// context.json (spec §7.3): the page, its route and state when the export was taken.
export function ContextPanel({ exp }) {
  return (
    <div data-testid="context" className="h-full overflow-auto p-3">
      {exp.context ? <JsonTree value={exp.context} /> : <p className="text-sm text-muted-foreground">No context in this export.</p>}
    </div>
  )
}
