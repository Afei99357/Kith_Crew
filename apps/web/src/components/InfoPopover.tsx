import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { onTopOfPage, useBubblePlacement } from "../floating.js";

/** Delay before a hover opens or closes the popover, so moving from the ⓘ into it keeps it open. */
const HOVER_DELAY_MS = 150;

/** The ⓘ and its bubble (drawn at the top of the page) count as one. */
const within = (node: Node | null, ...parts: { current: HTMLElement | null }[]) =>
  Boolean(node && parts.some((part) => part.current?.contains(node)));

/**
 * The one ⓘ used across the app: an ⓘ button whose popover opens on hover, keyboard focus or
 * click. Leaving it (pointer or focus), Escape or a click outside closes it.
 */
export function InfoPopover({
  label,
  children,
  align = "start",
}: {
  label: string;
  children: ReactNode;
  /** "end" opens the popover leftwards, for an ⓘ near the right edge. */
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLElement>(null);
  const placement = useBubblePlacement(open, anchor, bubble, align);
  const timer = useRef<number | undefined>(undefined);
  const later = (value: boolean) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(value), HOVER_DELAY_MS);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Close the popover before the form or dialog can handle the same Escape.
      event.preventDefault();
      event.stopPropagation();
      window.clearTimeout(timer.current);
      setOpen(false);
    };
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (within(event.target as Node, root, bubble)) return;
      setOpen(false);
    };
    document.addEventListener("keydown", closeOnEscape, true);
    document.addEventListener("mousedown", closeOnOutsideClick);
    return () => {
      document.removeEventListener("keydown", closeOnEscape, true);
      document.removeEventListener("mousedown", closeOnOutsideClick);
    };
  }, [open]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hover and focus wrapper; the ⓘ button is the control.
    <span
      className="limits-info"
      ref={root}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") later(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") later(false);
      }}
      onFocus={() => {
        window.clearTimeout(timer.current);
        setOpen(true);
      }}
      onBlur={(event) => {
        if (!within(event.relatedTarget as Node | null, root, bubble)) setOpen(false);
      }}
    >
      <button
        ref={anchor}
        type="button"
        className="limits-info-button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          window.clearTimeout(timer.current);
          setOpen(true);
        }}
      >
        i
      </button>
      {onTopOfPage(
        // Drawn at the top of the page, so a dialog or scrolling panel never cuts it off.
        <section
          ref={bubble}
          id={id}
          className="limits-info-popover"
          aria-label={label}
          hidden={!open}
          style={placement}
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") later(true);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== "touch") later(false);
          }}
          onBlur={(event) => {
            if (!within(event.relatedTarget as Node | null, root, bubble)) setOpen(false);
          }}
        >
          {children}
        </section>,
      )}
    </span>
  );
}
