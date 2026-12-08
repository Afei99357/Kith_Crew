/**
 * Fields whose visible text is cut off show their full value on hover: one listener for the
 * whole app sets the field's `title` while its text overflows, and never touches a title the
 * field was given on purpose.
 */

/** Marks a title this module set, so it may be replaced or cleared later. */
const MARK = "data-overflow-title";

/** The hover title for a field: its full text when that text is wider than the space shown. */
export function overflowTitle(field: {
  text: string;
  textWidth: number;
  availableWidth: number;
}): string | null {
  return field.text && field.textWidth > field.availableWidth + 0.5 ? field.text : null;
}

let canvas: HTMLCanvasElement | null = null;
function textWidth(text: string, style: CSSStyleDeclaration): number {
  canvas ??= document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return 0;
  context.font = style.font || `${style.fontSize} ${style.fontFamily}`;
  return context.measureText(text).width;
}

function measure(element: Element) {
  if (element instanceof HTMLSelectElement) {
    const style = getComputedStyle(element);
    return {
      text: element.selectedOptions[0]?.text ?? "",
      textWidth: textWidth(element.selectedOptions[0]?.text ?? "", style),
      availableWidth:
        element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    };
  }
  if (element instanceof HTMLTextAreaElement)
    return {
      text: element.value,
      // A textarea overflows down as well as across.
      textWidth:
        element.scrollHeight > element.clientHeight
          ? Number.POSITIVE_INFINITY
          : element.scrollWidth,
      availableWidth: element.clientWidth,
    };
  if (element instanceof HTMLInputElement && element.type !== "password")
    return {
      text: element.value,
      textWidth: element.scrollWidth,
      availableWidth: element.clientWidth,
    };
  return null;
}

function refresh(event: Event) {
  const element = event.target;
  if (!(element instanceof HTMLElement)) return;
  const field = measure(element);
  if (!field) return;
  if (element.hasAttribute("title") && !element.hasAttribute(MARK)) return;
  const title = overflowTitle(field);
  if (title) {
    element.setAttribute("title", title);
    element.setAttribute(MARK, "");
  } else {
    element.removeAttribute("title");
    element.removeAttribute(MARK);
  }
}

/** Installs the app-wide listener; returns its removal. */
export function installOverflowTitles(root: Document = document): () => void {
  root.addEventListener("pointerover", refresh, true);
  root.addEventListener("focusin", refresh, true);
  return () => {
    root.removeEventListener("pointerover", refresh, true);
    root.removeEventListener("focusin", refresh, true);
  };
}
