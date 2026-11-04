import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import {
  type Ref,
  use,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { Button } from "../ui/button";
import { BackgroundThreadContext } from "./backgroundThread";

export interface AssistantSelectionToolbarHandle {
  /** Cites the highlighted reply text, even before the toolbar shows; false when there is none. */
  citeSelection: () => boolean;
}

interface ToolbarSelection {
  citation: AssistantCitation;
  position: SelectionActionPoint;
  sourceAnchor: AssistantCitationSourceAnchor;
}

/** The viewport's highlighted reply text as a citation, or null when none of it can be cited. */
function readCitableSelection(
  viewport: HTMLElement,
  threadRef: ScopedThreadRef,
  pointer: SelectionActionPoint | null,
): ToolbarSelection | null {
  const captured = captureAssistantTextSelection(viewport, window.getSelection());
  const messageId = captured?.source.dataset.assistantCitationSource;
  if (!captured || !messageId) return null;
  const rect = captured.range.getBoundingClientRect();
  const viewportRect = viewport.getBoundingClientRect();
  if (!isSelectionRectVisible(rect, [viewportRect])) return null;
  // A selection can cross blocks with different clipping ancestors.
  const common = captured.range.commonAncestorContainer;
  const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
  let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
  let visible = false;
  for (; node && !visible; node = walker.nextNode()) {
    if (!captured.range.intersectsNode(node)) continue;
    if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none") continue;
    const fragment = document.createRange();
    fragment.selectNodeContents(node);
    if (node === captured.range.startContainer) {
      fragment.setStart(node, captured.range.startOffset);
    }
    if (node === captured.range.endContainer) {
      fragment.setEnd(node, captured.range.endOffset);
    }
    if (!fragment.toString().trim()) continue;
    const lines = Array.from(fragment.getClientRects());
    if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
    const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
    for (
      let element = node.parentElement;
      element && element !== viewport;
      element = element.parentElement
    ) {
      const style = getComputedStyle(element);
      const clipX = style.overflowX !== "visible";
      const clipY = style.overflowY !== "visible";
      if (!clipX && !clipY) continue;
      const bounds = element.getBoundingClientRect();
      const left = bounds.left + element.clientLeft;
      const top = bounds.top + element.clientTop;
      clips.push({
        left: clipX ? left : -Infinity,
        right: clipX ? left + element.clientWidth : Infinity,
        top: clipY ? top : -Infinity,
        bottom: clipY ? top + element.clientHeight : Infinity,
      });
    }
    visible = lines.some((line) => isSelectionRectVisible(line, clips));
  }
  if (!visible) return null;
  const rects = captured.range.getClientRects();
  const pointerOnText =
    pointer !== null &&
    Array.from(rects).some(
      (line) =>
        pointer.x >= line.left - 8 &&
        pointer.x <= line.right + 8 &&
        pointer.y >= line.top - 8 &&
        pointer.y <= line.bottom + 8,
    );
  return {
    sourceAnchor: { source: captured.source, range: captured.range, viewport },
    citation: {
      version: 1,
      ...threadRef,
      messageId: MessageId.make(messageId),
      ...captured.selector,
    },
    position: resolveSelectionActionPosition({
      bounds: viewportRect,
      selectionRect: rects.item(rects.length - 1) ?? rect,
      pointer: pointerOnText ? pointer : null,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    }),
  };
}

/**
 * Chromium's triple-click stops at an inline-flex chip, such as a thread link, so it selects only
 * the text on one side of it. Selects the clicked paragraph whole when it holds a chip.
 */
function selectParagraphAcrossChips(target: EventTarget | null, viewport: HTMLElement): void {
  let block =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (block && block !== viewport && getComputedStyle(block).display.startsWith("inline")) {
    block = block.parentElement;
  }
  if (!block || block === viewport || !viewport.contains(block)) return;
  let hasChip = false;
  const nestedBlock = document
    .createTreeWalker(block, NodeFilter.SHOW_ELEMENT, {
      acceptNode: (node) => {
        const display = getComputedStyle(node as Element).display;
        if (display === "inline" || display === "contents") return NodeFilter.FILTER_SKIP;
        if (display === "inline-flex") hasChip = true;
        return display.startsWith("inline") || display === "none"
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    })
    .nextNode();
  // A paragraph with blocks of its own (a list item's sublist) keeps the browser's selection.
  if (nestedBlock !== null || !hasChip) return;
  const range = document.createRange();
  range.selectNodeContents(block);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

export function AssistantSelectionToolbar({
  ref,
  viewport,
  threadRef,
  onCite,
}: {
  ref?: Ref<AssistantSelectionToolbarHandle> | undefined;
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
}) {
  const [selection, setSelection] = useState<ToolbarSelection | null>(null);
  const toolbarRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const gt = useGT();

  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  // True whenever there was a selection to cite, even if the composer then declines it.
  const cite = (current: ToolbarSelection | null) => {
    if (!current || current.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) return false;
    if (onCite(current.citation, current.sourceAnchor)) {
      window.getSelection()?.removeAllRanges();
      dismiss();
    }
    return true;
  };
  // A triple-click selects a paragraph and cites it at once, without waiting for the button.
  const citeTripleClick = useEffectEvent((event: MouseEvent) => {
    if (viewport && event.button === 0 && event.detail === 3) {
      selectParagraphAcrossChips(event.target, viewport);
      cite(readCitableSelection(viewport, threadRef, null));
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const rect = toolbar.getBoundingClientRect();
    toolbar.style.left = `${Math.max(8, Math.min(selection.position.x, window.innerWidth - rect.width - 8))}px`;
    toolbar.style.top = `${Math.max(8, Math.min(selection.position.y, window.innerHeight - rect.height - 8))}px`;
  }, [selection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: (pointer) => setSelection(readCitableSelection(viewport, threadRef, pointer)),
      onDismiss: () => setSelection(null),
    });
    actionsRef.current = actions;
    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      if (toolbar.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      toolbar.focus({ preventScroll: true });
    };
    const onClick = (event: MouseEvent) => citeTripleClick(event);
    // Tab belongs to the foreground chat; a background timeline only follows its selection.
    if (!backgroundThread) document.addEventListener("keydown", focusActions, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    viewport.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", focusActions, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      viewport.removeEventListener("click", onClick);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, threadRef, viewport]);

  const tooLong =
    selection !== null && selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  // The shortcut reads the selection itself, so it need not wait for the button's delay.
  useImperativeHandle(ref, () => ({
    citeSelection: () => cite(viewport && readCitableSelection(viewport, threadRef, null)),
  }));

  if (!selection) return null;
  return createPortal(
    <Button
      ref={toolbarRef}
      type="button"
      size="xs"
      variant="glass"
      disabled={tooLong}
      aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
      className="fixed z-50 max-w-[calc(100vw-1rem)]"
      style={{ left: selection.position.x, top: selection.position.y }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => cite(selection)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <QuoteIcon aria-hidden="true" className="size-3.5" />
      {tooLong
        ? gt`Shorten selection`
        : gt({ context: "verb, button that quotes the selected text" })`Cite`}
    </Button>,
    document.body,
  );
}
