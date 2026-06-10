'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { cn, ChevronDownIcon, CheckIcon } from '@eazepay/ui/web';

/**
 * FilterDropdown — house-style replacement for the native <select> filter
 * control. The native menu renders the OS-dark popup; this keeps the OPEN
 * menu on-brand (white surface, hairline ring, navy text, paper hover).
 *
 * Behaviour parity with <select>: keyboard nav (ArrowUp/Down, Enter,
 * Escape, Home/End), click-away-to-close, role=listbox/option +
 * aria-selected. Value is controlled by the parent — the caller owns the
 * filter LOGIC (URL ?band= / vertical state); this only swaps the control.
 */

export type FilterOption = {
  value: string;
  label: string;
};

export function FilterDropdown({
  options,
  value,
  onChange,
  label,
  className = '',
  minWidthClassName = 'min-w-[150px]',
}: {
  options: FilterOption[];
  value: string;
  onChange: (value: string) => void;
  /** Accessible name for the trigger (the control's purpose, e.g. "Filter by vertical"). */
  label: string;
  className?: string;
  minWidthClassName?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const prevOpen = useRef(false);
  const listboxId = useId();

  const selected = options.find((o) => o.value === value) ?? options[0];
  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );

  /* Click-away to close — pointerdown so it fires before focus shifts. */
  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  /* Opening seeds the highlight on the current selection and focuses the
   * list so arrow keys work immediately. Closing returns focus to the trigger
   * (WAI-ARIA listbox pattern) — guarded by prevOpen so we never steal focus
   * on the initial mount. */
  useEffect(() => {
    if (open) {
      setActiveIndex(selectedIndex);
      listRef.current?.focus();
    } else if (prevOpen.current) {
      triggerRef.current?.focus();
    }
    prevOpen.current = open;
  }, [open, selectedIndex]);

  function commit(index: number) {
    const opt = options[index];
    if (opt) onChange(opt.value);
    setOpen(false);
  }

  function onTriggerKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setOpen(true);
    }
  }

  function onListKeyDown(e: React.KeyboardEvent) {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActiveIndex((i) => Math.min(options.length - 1, i + 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActiveIndex((i) => Math.max(0, i - 1));
        break;
      case 'Home':
        e.preventDefault();
        setActiveIndex(0);
        break;
      case 'End':
        e.preventDefault();
        setActiveIndex(options.length - 1);
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        commit(activeIndex);
        break;
      case 'Escape':
        e.preventDefault();
        setOpen(false);
        break;
      case 'Tab':
        setOpen(false);
        break;
    }
  }

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={label}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onTriggerKeyDown}
        className={cn(
          'inline-flex h-10 w-full items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 text-[13px] text-ink outline-none transition-colors hover:bg-paper focus-visible:border-soft focus-visible:ring-2 focus-visible:ring-border-focus',
          minWidthClassName,
        )}
      >
        <span className="truncate">{selected?.label}</span>
        <ChevronDownIcon
          size={14}
          aria-hidden
          className={cn('shrink-0 text-soft transition-transform', open && 'rotate-180')}
        />
      </button>

      {open && (
        <ul
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label={label}
          tabIndex={-1}
          onKeyDown={onListKeyDown}
          className="absolute left-0 top-[calc(100%+4px)] z-30 max-h-72 min-w-full overflow-auto rounded-lg border border-line bg-surface p-1 outline-none ring-1 ring-line2"
        >
          {options.map((opt, i) => {
            const isSelected = opt.value === value;
            const isActive = i === activeIndex;
            return (
              <li
                key={opt.value}
                role="option"
                aria-selected={isSelected}
                onMouseEnter={() => setActiveIndex(i)}
                onClick={() => commit(i)}
                className={cn(
                  'flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-[13px] text-ink',
                  isActive ? 'bg-paper' : 'bg-transparent',
                )}
              >
                <span className="truncate">{opt.label}</span>
                {isSelected && (
                  <CheckIcon size={14} aria-hidden className="shrink-0 text-blue-500" />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
