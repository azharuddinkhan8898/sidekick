import { useRef, useState } from 'react'
import { FileArchive } from 'lucide-react'
import { cn } from '@/lib/utils'

export const DROP_COPY = 'Drop a Sidekick export (.zip) here, or choose a file. Nothing is uploaded.'

// The way in (spec §8.2): drop a zip, or click to choose one. The file is read in this tab; `error` is the
// one plain sentence a file that isn't a current export gets (ruling 7), and the zone stays usable.
export function DropZone({ onFile, error = '' }) {
  const input = useRef(null)
  const [over, setOver] = useState(false)
  const take = (files) => {
    const file = files && files[0]
    if (file) onFile(file)
  }
  return (
    <div className="flex h-full items-center justify-center p-8">
      <div
        role="button"
        tabIndex={0}
        aria-label="Choose a Sidekick export"
        onClick={() => input.current && input.current.click()}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.current && input.current.click() } }}
        onDragOver={(e) => { e.preventDefault(); setOver(true) }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files) }}
        className={cn(
          'flex w-full max-w-xl cursor-pointer flex-col items-center gap-4 rounded-xl border-2 border-dashed p-12 text-center',
          over ? 'border-primary bg-accent' : 'border-border'
        )}
      >
        <FileArchive className="size-10 text-muted-foreground" aria-hidden="true" />
        <p className="text-base">{DROP_COPY}</p>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <input
          ref={input}
          type="file"
          accept=".zip"
          className="sr-only"
          data-testid="file-input"
          onChange={(e) => { take(e.target.files); e.target.value = '' }}
        />
      </div>
    </div>
  )
}
