import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

interface CompactSearchInputProps extends ComponentProps<typeof Input> {
  compactWeb: boolean
  value: string
}

/** The mock uses only the input border. Native :focus-visible also matches text input taps. */
export function CompactSearchInput({
  compactWeb,
  className,
  value,
  onFocus,
  onBlur,
  onChange,
  ...props
}: CompactSearchInputProps) {
  const tabIntent = useRef(false)
  const [tabFocused, setTabFocused] = useState(false)

  useEffect(() => {
    if (!compactWeb) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') tabIntent.current = true
    }
    const handlePointerDown = () => {
      tabIntent.current = false
      setTabFocused(false)
    }
    // Capture also covers programmatic focus from the adjacent search button.
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [compactWeb])

  return (
    <Input
      {...props}
      value={value}
      onFocus={(event) => {
        setTabFocused(compactWeb && tabIntent.current)
        onFocus?.(event)
      }}
      onBlur={(event) => {
        setTabFocused(false)
        onBlur?.(event)
      }}
      onChange={(event) => {
        setTabFocused(false)
        onChange?.(event)
      }}
      className={cn(
        className,
        compactWeb &&
          'max-lg:h-11 max-lg:placeholder:text-[#94A3B8] max-lg:focus:outline-none max-lg:focus:ring-0 max-lg:focus-visible:ring-0',
        compactWeb && !value && 'max-lg:focus:border-border max-lg:focus-visible:border-border',
        compactWeb &&
          value &&
          'max-lg:border-[#94A3B8] max-lg:focus:border-[#94A3B8] max-lg:focus-visible:border-[#94A3B8] max-lg:pl-4',
        compactWeb &&
          tabFocused &&
          'max-lg:focus-visible:border-[#64748B] dark:max-lg:focus-visible:border-[#94A3B8]',
      )}
    />
  )
}
