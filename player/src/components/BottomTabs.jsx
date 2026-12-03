import { useMemo } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ConsolePanel } from './ConsolePanel'
import { ContextPanel } from './ContextPanel'
import { NetworkPanel } from './NetworkPanel'
import { callRowsOf, clipRows, consoleRowsOf } from '@/export/model'

// Console · Network · Context (spec §8.3), and Elements when there's a replay (Plan 15b). The open tab is the
// Player's, so a pick can switch to Elements.
export function BottomTabs({ exp, problems, range, ts, seekCount, onSeek, tab = 'console', onTab = () => {}, elements = null }) {
  const consoleRows = useMemo(() => clipRows(consoleRowsOf(exp.console), range.startTs), [exp, range.startTs])
  const callRows = useMemo(() => clipRows(callRowsOf(exp.har), range.startTs), [exp, range.startTs])
  const shared = { exp, problems, ts, seekCount, onSeek }
  return (
    <Tabs value={tab} onValueChange={onTab} className="flex h-full flex-col gap-0">
      <TabsList className="h-8 rounded-none border-b bg-transparent px-2">
        <TabsTrigger value="console">{`Console ${consoleRows.length}`}</TabsTrigger>
        <TabsTrigger value="network">{`Network ${callRows.length}`}</TabsTrigger>
        <TabsTrigger value="context">Context</TabsTrigger>
        {elements ? <TabsTrigger value="elements">Elements</TabsTrigger> : null}
      </TabsList>
      <TabsContent value="console" className="min-h-0 flex-1">
        <ConsolePanel {...shared} rows={consoleRows} startTs={range.startTs} />
      </TabsContent>
      <TabsContent value="network" className="min-h-0 flex-1">
        <NetworkPanel {...shared} rows={callRows} range={range} />
      </TabsContent>
      <TabsContent value="context" className="min-h-0 flex-1">
        <ContextPanel exp={exp} />
      </TabsContent>
      {elements ? (
        <TabsContent value="elements" className="min-h-0 flex-1">
          {elements}
        </TabsContent>
      ) : null}
    </Tabs>
  )
}
