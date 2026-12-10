"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/** A small "?" that explains a page or control on hover, focus or tap, so
 * screens stay quiet until someone wants the explanation. */
export function HelpTip({ children, label = "What is this?" }: { children: ReactNode; label?: string }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number; width: number } | null>(null);
  const id = useId();
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    // Fixed position from the icon, clamped to the viewport with a 16px gutter.
    const measure = () => {
      const rect = wrap.current?.getBoundingClientRect();
      if (!rect) return;
      const viewport = document.documentElement.clientWidth;
      const width = Math.min(288, viewport - 32);
      const left = Math.min(Math.max(16, rect.left), viewport - width - 16);
      setPlace({ top: rect.bottom + 8, left, width });
    };
    measure();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const onDown = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    // Opening can scroll the icon into view; only later scrolling closes it.
    const openedAt = Date.now();
    const onScroll = () => (Date.now() - openedAt > 400 ? setOpen(false) : measure());
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [open]);
  return (
    <span
      ref={wrap}
      className="relative inline-flex align-middle"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={label}
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-slate-300 text-[11px] font-semibold leading-none text-slate-500 hover:border-brand-navy hover:text-brand-navy focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-orange/60"
      >
        ?
      </button>
      {open && (
        <span
          id={id}
          role="tooltip"
          style={place ? { top: place.top, left: place.left, width: place.width } : undefined}
          className={`fixed z-50 rounded-lg border border-slate-200 bg-white p-3 text-left text-xs font-normal leading-relaxed tracking-normal text-slate-700 shadow-lg`}
        >
          {children}
        </span>
      )}
    </span>
  );
}
