import { cn } from "@/lib/utils"
import { formatDays } from "@/lib/format"

/** A rounding balance in words: days left unbilled, days over-billed, or even. */
export function Balance({
  days,
  className,
}: {
  days: string
  className?: string
}) {
  const n = Number(days)
  if (n === 0) return <span className={className}>Even</span>
  return (
    <span
      className={cn(
        "font-mono tabular-nums",
        n > 0 ? "text-amber-300" : "text-sky-300",
        className
      )}
    >
      {formatDays(days.replace(/^-/, ""))} {n > 0 ? "unbilled" : "over-billed"}
    </span>
  )
}
