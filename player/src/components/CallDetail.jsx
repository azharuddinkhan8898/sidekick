import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

const pretty = (text) => {
  try { return JSON.stringify(JSON.parse(text), null, 2) } catch { return text }
}
const TIMINGS = ['blocked', 'dns', 'connect', 'ssl', 'send', 'wait', 'receive']

function HeaderList({ title, headers }) {
  return (
    <section className="mb-3">
      <h4 className="mb-1 font-sans text-xs font-medium">{title}</h4>
      {headers && headers.length ? (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3">
          {headers.map((h, i) => [<dt key={`k${i}`} className="text-muted-foreground">{h.name}</dt>, <dd key={`v${i}`} className="break-all">{h.value}</dd>])}
        </dl>
      ) : <p className="text-muted-foreground">None</p>}
    </section>
  )
}

// One call: Headers / Payload / Response / Timing, like Chrome's (spec §8.3). Values are shown as they are,
// so a "[dropped]" says something was sent.
export function CallDetail({ row, onClose }) {
  const { request = {}, response = {}, timings = {} } = row.entry
  const content = response.content || {}
  const post = request.postData && request.postData.text
  return (
    <div data-testid="call-detail" className="flex h-full min-w-0 flex-1 flex-col border-l">
      <Tabs defaultValue="headers" className="flex min-h-0 flex-1 flex-col gap-0">
        <div className="flex items-center border-b px-2">
          <TabsList className="h-8 bg-transparent">
            <TabsTrigger value="headers">Headers</TabsTrigger>
            <TabsTrigger value="payload">Payload</TabsTrigger>
            <TabsTrigger value="response">Response</TabsTrigger>
            <TabsTrigger value="timing">Timing</TabsTrigger>
          </TabsList>
          <Button size="xs" variant="ghost" className="ml-auto" onClick={onClose}>Close</Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs">
          <TabsContent value="headers">
            <HeaderList title="General" headers={[{ name: 'URL', value: row.url }, { name: 'Method', value: row.method }, { name: 'Status', value: row.statusLabel }, ...(row.error ? [{ name: 'Error', value: row.error }] : [])]} />
            <HeaderList title="Request headers" headers={request.headers} />
            <HeaderList title="Response headers" headers={response.headers} />
          </TabsContent>
          <TabsContent value="payload">
            {request.queryString && request.queryString.length ? <HeaderList title="Query string" headers={request.queryString} /> : null}
            {post ? <pre className="whitespace-pre-wrap break-all">{pretty(post)}</pre> : <p className="text-muted-foreground">No payload</p>}
          </TabsContent>
          <TabsContent value="response">
            {row.truncated ? <p className="mb-2 font-sans text-amber-700">The body was cut short when it was captured.</p> : null}
            {row.bodySkipped ? <p className="mb-2 font-sans text-muted-foreground">{`The body wasn't kept (${row.bodySkipped}).`}</p> : null}
            {typeof content.text === 'string' && content.text
              ? (content.encoding === 'base64'
                  ? <p className="text-muted-foreground">{`Binary body, ${content.text.length} characters of base64.`}</p>
                  : <pre className="whitespace-pre-wrap break-all">{pretty(content.text)}</pre>)
              : (row.bodySkipped ? null : <p className="text-muted-foreground">No response body</p>)}
          </TabsContent>
          <TabsContent value="timing">
            {row.timingSource === 'route'
              ? <p className="mb-2 font-sans text-muted-foreground">Timed by Sidekick's auth route (Chromium has no breakdown for routed calls).</p>
              : null}
            <dl className="grid grid-cols-[max-content_1fr] gap-x-3">
              {TIMINGS.map((k) => [<dt key={`k${k}`} className="text-muted-foreground">{k}</dt>, <dd key={`v${k}`}>{timings[k] >= 0 ? `${Math.round(timings[k] * 10) / 10} ms` : '—'}</dd>])}
              <dt className="text-muted-foreground">total</dt><dd>{`${Math.round(row.timeMs)} ms`}</dd>
            </dl>
          </TabsContent>
        </div>
      </Tabs>
    </div>
  )
}
