import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { problemMarkdown } from '@/export/copy-for-ai'

// Copy a problem for an AI (ruling 17), or any text `text()` makes (Plan 15b: a picked element). When the
// clipboard says no, the text opens in a dialog to copy by hand.
export function CopyForAIButton({ exp, problemId, text: textOf, size = 'xs', variant = 'outline' }) {
  const [fallback, setFallback] = useState('')
  const [copied, setCopied] = useState(false)
  const copy = () => {
    const text = textOf ? textOf() : problemMarkdown(exp, problemId)
    const write = navigator.clipboard && navigator.clipboard.writeText
      ? navigator.clipboard.writeText(text)
      : Promise.reject(new Error('no clipboard'))
    write.then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }, () => setFallback(text))
  }
  return (
    <>
      <Button size={size} variant={variant} onClick={copy} aria-label="Copy for AI">
        {copied ? 'Copied' : 'Copy for AI'}
      </Button>
      <Dialog open={Boolean(fallback)} onOpenChange={(open) => { if (!open) setFallback('') }}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Copy for AI</DialogTitle>
            <DialogDescription>The clipboard isn't available here: select the text and copy it.</DialogDescription>
          </DialogHeader>
          <textarea
            aria-label="Copy for AI"
            readOnly
            value={fallback}
            className="h-80 w-full rounded-md border bg-muted p-2 font-mono text-xs"
            onFocus={(e) => e.target.select()}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
