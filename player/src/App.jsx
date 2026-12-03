import { useEffect, useState } from 'react'
import { DropZone } from '@/components/DropZone'
import { Player } from '@/components/Player'
import { FolderRunView } from '@/components/FolderRunView'
import { ExportBoundary } from '@/components/ExportBoundary'
import { ExportError, loadExport } from '@/export/load'
import { makeRrwebReplayer } from '@/playback/replayer'

// The drop zone until an export opens; Open another goes back to it. `?src=` is reserved for the
// upload-and-link step (spec §8.2, ruling 6): nothing reads it yet, and nothing is fetched.
export function App({ makeReplayer = makeRrwebReplayer }) {
  const [exp, setExp] = useState(null)
  const [error, setError] = useState('')
  // The export's font blob: URLs (Plan 15b) go when it closes: Open another, an error, or the page leaving.
  useEffect(() => () => { if (exp && exp.release) exp.release() }, [exp])
  const onFile = (file) => {
    setError('')
    loadExport({ kind: 'file', file }).then(setExp, (err) => {
      setError(err instanceof ExportError ? err.message : "This file couldn't be opened.")
    })
  }
  // Plan 21 (F14): a folder run opens on its list of tests; any other export is as before.
  if (exp && exp.kind === 'folder-run') {
    return <FolderRunView run={exp} makeReplayer={makeReplayer} onOpenAnother={() => setExp(null)} />
  }
  if (exp) {
    return (
      <ExportBoundary onError={(sentence) => { setExp(null); setError(sentence) }}>
        <Player exp={exp} makeReplayer={makeReplayer} onOpenAnother={() => setExp(null)} />
      </ExportBoundary>
    )
  }
  return <DropZone onFile={onFile} error={error} />
}
