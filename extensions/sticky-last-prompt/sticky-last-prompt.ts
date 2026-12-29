/**
 * sticky-last-prompt — Pin the user message your viewport is currently in to
 * the top of pi's fullscreen TUI; click the pinned bar to jump to it.
 *
 * Behavior:
 *   - A framed bar pins to the very top of the screen, showing the latest
 *     prompt with a margin button that expands it to its full wrapped text. The
 *     prompt must have scrolled completely above the viewport's top edge -
 *     the newest message with not a single row left on screen, so the
 *     pinned jump always targets something invisible. While that newest
 *     above-the-edge message still has rows on screen the bar hides rather
 *     than duplicate text painted directly beneath it; only once the message
 *     is entirely out of view does it become the pin (whitespace collapsed,
 *     ellipsized). While a newer prompt is still crossing the edge, older
 *     fully-hidden prompts do NOT keep the pin — the bar just stays blank.
 *     Skill invocations count as prompts too: pi renders them as collapsible
 *     `[skill] name` blocks rather than user messages, so they are pinned
 *     under their skill name.
 *   - Left-clicking the bar scrolls the transcript so the currently shown
 *     message sits right below the bar. Everything else (wheel, selection,
 *     drag, other buttons) behaves exactly as stock pi.
 *
 * Why instance patches instead of a public mouse API (pi 0.84.x):
 *   TuiAltScreen registers its input listener at construction time — before
 *   any extension can — and consumes every parsed SGR click unconditionally
 *   (scrollbar first, then text selection). Neither `tui.addInputListener`
 *   nor `ctx.ui.onTerminalInput` ever sees clicks, and overlays receive
 *   keyboard only. The seams left are two internal methods, both wrapped on
 *   the renderer instance (restored on session_shutdown):
 *     - `handleSelectionMouseEvent` receives every non-scrollbar click with
 *       parsed coordinates; we swallow exactly one gesture: a left-button
 *       press inside the bar.
 *     - `hasOverlay()` gates scrollbar dragging and selection anchoring;
 *       pi bails out of both whenever ANY overlay is visible. While our
 *       non-capturing bar is the only visible overlay we report "none", so
 *       the scrollbar stays draggable; with any other overlay on top, stock
 *       suppression applies untouched.
 *
 * Caveats:
 *   - Depends on pi internals (renderer methods, overlay stack shape).
 *     All access is defensive; if pi renames things, clicking silently
 *     stops working but nothing else breaks.
 */

import {
	type ExtensionAPI,
	SkillInvocationMessageComponent,
	type Theme,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

// ═══════════════════════════════════════════════════════════════
// Structural types for pi internals (defensively accessed)
// ═══════════════════════════════════════════════════════════════

/** Parsed SGR mouse event as delivered by pi's alt-screen renderer. */
interface MouseEventLike {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

interface ScrollViewLike {
	scrollTop: number;
	contentHeight?: number;
	child?: unknown;
	getContentWidth?(width: number): number;
	scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): void;
}

/** One entry of TUI.overlayStack (private in pi-tui; read defensively). */
interface OverlayEntryLike {
	component?: unknown;
	hidden?: boolean;
}

/**
 * The fullscreen renderer (TuiAltScreen). Members beyond TUI are internal:
 * kept optional so a pi update degrades to "clicks don't work", not crashes.
 */
type AltScreen = TUI & {
	layoutRoot?: { entries?: readonly { component?: unknown }[] | null } | null;
	getPrimaryScrollView?: () => ScrollViewLike | undefined;
	handleSelectionMouseEvent?: (event: MouseEventLike) => unknown;
	overlayStack?: readonly unknown[];
	isOverlayVisible?: (entry: unknown) => boolean;
};

// ═══════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════

const WIDGET_ID = "sticky-last-prompt";
const PIN_ICON = "\uf007"; // nf-fa-thumb_tack, same glyph other pi pins use

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function padToWidth(text: string, width: number): string {
	const pad = width - visibleWidth(text);
	return pad > 0 ? text + " ".repeat(pad) : text;
}

function measureLines(component: unknown, width: number): number {
	try {
		const render = (component as { render?: (w: number) => string[] }).render;
		return typeof render === "function"
			? (render.call(component, width)?.length ?? 0)
			: 0;
	} catch {
		return 0;
	}
}

/** The children array of a pi-tui Container whose lines are its children's,
 *  concatenated: Container itself, or a subclass that only overrides
 *  bookkeeping (Pi-Bolt's TranscriptContainer filters invalidate()). Tested
 *  by class and by the render methods it keeps rather than by class name, so
 *  a subclass pi grows for its own rendering stays opaque — its lines are then
 *  measured as one block instead of being recomputed from children that don't
 *  add up to them. Requiring this copy's class identity (not a name) means a
 *  duplicate pi-tui copy would fail everywhere and the bar would silently
 *  disappear, where the old name test survived it — both hosts share one copy
 *  today, and the render checks below can only compare within one copy anyway.
 *  Returns the array rather than a boolean because reading `children` is not
 *  free under Pi-Bolt: its getter marks the container dirty in its parent
 *  (defeating incremental line reuse), so each visit reads it once.
 *  UserMessageComponent extends Container — always test for the message
 *  component BEFORE recursing into containers. */
function plainContainerChildren(
	value: unknown,
): readonly unknown[] | undefined {
	if (!(value instanceof Container)) return undefined;
	if ((value as { render?: unknown }).render !== Container.prototype.render)
		return undefined;
	// Pi-Bolt's Container.render() is literally renderShared(width).slice(),
	// so a subclass that overrides renderShared keeps the base render() and
	// passes the check above while painting its own lines — that is what this
	// second check catches. Stock pi-tui has no renderShared, so the check is
	// skipped there.
	const shared = (Container.prototype as { renderShared?: unknown })
		.renderShared;
	if (
		shared !== undefined &&
		(value as { renderShared?: unknown }).renderShared !== shared
	)
		return undefined;
	const children = (value as { children?: unknown }).children;
	return Array.isArray(children) ? children : undefined;
}

/** One user message located in document coordinates (end is exclusive). */
interface UserAnchor {
	start: number;
	end: number;
	text: string;
}

/**
 * Accumulate document line offsets down the transcript tree, recording EVERY
 * prompt component's start row and text — UserMessageComponent plus
 * SkillInvocationMessageComponent (a `/skill` invocation renders as a
 * collapsible `[skill] name` block, not as a user message, and with no
 * trailing args it is the whole prompt). Recurses only into plain Containers
 * (pure concatenation of children) so offsets match exactly what the
 * transcript ScrollView paints.
 */
function collectUserAnchors(
	children: readonly unknown[],
	width: number,
	offset: number,
	found: UserAnchor[],
): number {
	for (const child of children) {
		if (child instanceof UserMessageComponent) {
			const text = collapseWhitespace(
				extractUserText((child as unknown as { text?: unknown }).text),
			);
			const height = measureLines(child, width);
			if (text) found.push({ start: offset, end: offset + height, text });
			offset += height;
		} else if (child instanceof SkillInvocationMessageComponent) {
			// Label mirrors pi's own collapsed rendering: "[skill] name".
			const name = (child as unknown as { skillBlock?: { name?: unknown } })
				.skillBlock?.name;
			const height = measureLines(child, width);
			if (typeof name === "string" && name.trim()) {
				found.push({
					start: offset,
					end: offset + height,
					text: `[skill] ${collapseWhitespace(name)}`,
				});
			}
			offset += height;
		} else {
			const nested = plainContainerChildren(child);
			if (nested !== undefined) {
				offset = collectUserAnchors(nested, width, offset, found);
			} else {
				offset += measureLines(child, width);
			}
		}
	}
	return offset;
}

/** Pull plain text out of a stored user message content field (skill blocks
 *  are handled separately — see collectUserAnchors). */
function extractUserText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
		) {
			parts.push((part as { text: string }).text);
		}
	}
	return parts.join("\n");
}

/** Renders nothing; the widget factory returning it just wires up state. */
const EMPTY_COMPONENT: Component = {
	render: () => [],
	invalidate: () => {},
};

// ═══════════════════════════════════════════════════════════════
// Pin bar - framed prompt with a collapsible full-text view
// ═══════════════════════════════════════════════════════════════

class PinBar implements Component {
	/** Rows currently painted by the bar - the click hit-test height. */
	renderedRows = 0;
	private theme: Theme | undefined;
	private expanded = false;
	private lastText = "";
	private toggleColumn = -1;
	private promptStartRow = -1;
	private promptEndRow = -1;

	constructor(private readonly getText: () => string) {}

	setTheme(theme: Theme): void {
		this.theme = theme;
	}

	reset(): void {
		this.theme = undefined;
		this.renderedRows = 0;
		this.expanded = false;
		this.lastText = "";
		this.toggleColumn = -1;
		this.promptStartRow = -1;
		this.promptEndRow = -1;
	}

	isToggleHit(x: number, y: number): boolean {
		return (
			y === this.promptStartRow &&
			x >= this.toggleColumn &&
			x < this.toggleColumn + 3
		);
	}

	isPromptHit(y: number): boolean {
		return y >= this.promptStartRow && y < this.promptEndRow;
	}

	toggleExpanded(): void {
		this.expanded = !this.expanded;
	}

	render(width: number): string[] {
		const theme = this.theme;
		const text = this.getText();
		if (!theme || !text) {
			this.renderedRows = 0;
			this.toggleColumn = -1;
			this.promptStartRow = -1;
			this.promptEndRow = -1;
			return [];
		}
		if (text !== this.lastText) {
			this.expanded = false;
			this.lastText = text;
		}
		if (width < 2) {
			this.renderedRows = 1;
			this.toggleColumn = 0;
			this.promptStartRow = 0;
			this.promptEndRow = 1;
			return [theme.bg("userMessageBg", truncateToWidth(text, width, ""))];
		}
		if (width < 24) {
			const innerWidth = width - 2;
			const compactToggle = this.expanded ? "▲" : "▼";
			this.toggleColumn = 1;
			this.promptStartRow = 1;
			this.promptEndRow = 2;
			this.renderedRows = 3;
			return [
				theme.fg("border", `╭${"─".repeat(innerWidth)}╮`),
				`${theme.fg("border", "│")}${theme.bg("userMessageBg", theme.fg("border", compactToggle) + " ".repeat(innerWidth - 1))}${theme.fg("border", "│")}`,
				theme.fg("border", `╰${"─".repeat(innerWidth)}╯`),
			];
		}

		const innerWidth = width - 2;
		const toggle = theme.fg("border", this.expanded ? "[▲]" : "[▼]");
		const toggleGap = innerWidth >= 4 ? 1 : 0;
		const toggleWidth = Math.min(3, innerWidth);
		const contentWidth = Math.max(0, innerWidth - toggleWidth - toggleGap);
		const promptPrefix = ` ${theme.fg("accent", PIN_ICON)} `;
		const continuationPrefix = "   ";
		const labelWidth = Math.max(
			0,
			contentWidth - visibleWidth(continuationPrefix),
		);
		const rawLines = this.expanded
			? wrapTextWithAnsi(text, Math.max(1, labelWidth))
			: [truncateToWidth(text, Math.max(0, labelWidth), "…")];
		const promptLines = rawLines.map((line, index) => {
			const prefix = index === 0 ? promptPrefix : continuationPrefix;
			const label = truncateToWidth(
				line,
				Math.max(0, contentWidth - visibleWidth(prefix)),
				"",
			);
			const rowContent = padToWidth(
				prefix + theme.fg("userMessageText", label),
				contentWidth,
			);
			const rowWithToggle =
				index === 0
					? rowContent + " ".repeat(toggleGap) + toggle
					: rowContent + " ".repeat(toggleWidth + toggleGap);
			return `${theme.fg("border", "│")}${theme.bg("userMessageBg", rowWithToggle)}${theme.fg("border", "│")}`;
		});
		const title = " Previous user prompt ";
		const titleWidth = visibleWidth(title);
		const topFillWidth = Math.max(0, innerWidth - 1 - titleWidth);
		const top = `${theme.fg("border", `╭─${title}${"─".repeat(topFillWidth)}╮`)}`;
		const bottom = theme.fg("border", `╰${"─".repeat(innerWidth)}╯`);
		const rows = [top, ...promptLines, bottom];
		this.toggleColumn = width - 1 - toggleWidth;
		this.promptStartRow = 1;
		this.promptEndRow = 1 + promptLines.length;
		this.renderedRows = rows.length;
		return rows;
	}

	invalidate(): void {}
}

// ═══════════════════════════════════════════════════════════════
// Extension
// ═══════════════════════════════════════════════════════════════

export default function stickyLastPrompt(pi: ExtensionAPI): void {
	let altScreen: AltScreen | undefined;
	let overlay: OverlayHandle | null = null;
	const patchedRenderers = new WeakSet<AltScreen>();
	/** Anchor cache keyed by everything that moves content: width, height,
	 *  and the document's children identity — transcript rebuilds (/tree
	 *  navigation, compaction, session load) go through Container.clear(),
	 *  which replaces that array wholesale even at identical heights. Known
	 *  gap: a rebuild that clears only a NESTED chat container (Pi-Bolt's
	 *  TranscriptContainer) leaves this key untouched, so the cache can keep
	 *  labels from the old branch when the height matches — stock pi 1.4 has
	 *  the same gap. */
	let anchorCache: {
		width: number;
		contentHeight: number | undefined;
		children: readonly unknown[] | undefined;
		anchors: UserAnchor[];
	} | null = null;

	const bar = new PinBar(() => currentSelection()?.text ?? "");

	// ─── Transcript access ────────────────────────────────────────

	function primaryScrollView(): ScrollViewLike | undefined {
		const screen = altScreen;
		if (!screen) return undefined;
		try {
			const direct = screen.getPrimaryScrollView?.();
			if (direct) return direct;
		} catch {
			/* fall through to layout scan */
		}
		const entries = screen.layoutRoot?.entries;
		const found = entries?.find((entry) => {
			const component = entry?.component as { primary?: unknown } | undefined;
			return !!component && component.primary === true;
		});
		return found?.component as ScrollViewLike | undefined;
	}

	function terminalWidth(): number {
		return Math.max(1, altScreen?.terminal.columns ?? 80);
	}

	/** All prompts in document order (cache policy: see anchorCache). */
	function userAnchors(sv: ScrollViewLike, width: number): UserAnchor[] {
		const contentHeight = sv.contentHeight;
		const docChildren = (sv.child as { children?: unknown[] } | undefined)
			?.children;
		const children = Array.isArray(docChildren) ? docChildren : undefined;
		if (
			anchorCache &&
			anchorCache.width === width &&
			anchorCache.contentHeight === contentHeight &&
			anchorCache.children === children
		) {
			return anchorCache.anchors;
		}
		const anchors: UserAnchor[] = [];
		if (children) {
			collectUserAnchors(children, width, 0, anchors);
		}
		anchorCache = { width, contentHeight, children, anchors };
		return anchors;
	}

	/** The pin target: latest prompt whose rows have ALL scrolled past the
	 *  viewport's top edge (hiding rules: see module header). Re-resolved on
	 *  every paint so scrolling re-pins or clears the bar without polling. */
	function currentSelection(): UserAnchor | undefined {
		const sv = primaryScrollView();
		if (!sv) return undefined;
		const width =
			typeof sv.getContentWidth === "function"
				? sv.getContentWidth(terminalWidth())
				: terminalWidth();
		const anchors = userAnchors(sv, Math.max(1, width));
		const limit = sv.scrollTop;
		let selected: UserAnchor | undefined;
		for (const anchor of anchors) {
			if (anchor.start < limit) selected = anchor;
		}
		// Still has rows on screen → hide instead of duplicating them.
		if (selected && selected.end > limit) return undefined;
		return selected;
	}

	// ─── Click → jump ─────────────────────────────────────────────

	/** Consume left-button presses on the prompt or its expand/collapse button.
	 *  The frame itself remains non-capturing. Motion (bit 32), other buttons,
	 *  and releases pass through untouched, matching pi's scrollbar press test. */
	function tryConsumeClick(event: MouseEventLike): boolean {
		if (!overlay || overlay.isHidden()) return false;
		if (event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0)
			return false;
		if (bar.isToggleHit(event.x, event.y)) {
			bar.toggleExpanded();
			altScreen?.requestRender();
			return true;
		}
		if (!bar.isPromptHit(event.y)) return false;
		jumpToPinnedMessage();
		return true;
	}

	function jumpToPinnedMessage(): void {
		const selected = currentSelection();
		if (!selected) return;
		const sv = primaryScrollView();
		if (!sv) return;
		// Land the message right below the bar; disableFollow keeps the view
		// there instead of live-tail yanking it back (same as pi's search jump).
		sv.scrollTo(Math.max(0, selected.start - bar.renderedRows), {
			disableFollow: true,
		});
		altScreen?.requestRender();
	}

	// ─── Renderer patches (the only seams that see clicks) ───────

	/** While the ONLY visible overlay is our non-capturing bar, report "no
	 *  overlay" so pi's `getScrollbarTargetAt` and selection anchor stop
	 *  bailing on `hasOverlay()` — scrollbar dragging/hover and mouse text
	 *  selection work as if the bar weren't there. Any other visible overlay
	 *  (search box, dialogs, other extensions) keeps stock suppression. */
	function installHasOverlayPatch(screen: AltScreen): boolean {
		if (typeof screen.hasOverlay !== "function") return false;
		const originalHasOverlay = screen.hasOverlay.bind(screen);
		const isVisible = (entry: OverlayEntryLike): boolean => {
			try {
				return typeof screen.isOverlayVisible === "function"
					? screen.isOverlayVisible(entry)
					: !entry.hidden;
			} catch {
				return true; // assume visible → conservative (keeps suppression)
			}
		};
		screen.hasOverlay = (): boolean => {
			const stack = screen.overlayStack;
			if (!Array.isArray(stack)) return originalHasOverlay();
			for (const raw of stack) {
				const entry = raw as OverlayEntryLike;
				if (!isVisible(entry)) continue;
				if (entry.component !== bar) return originalHasOverlay();
			}
			return false; // nothing but our bar → act overlay-free
		};
		return true;
	}

	function installRendererPatches(screen: AltScreen): void {
		if (patchedRenderers.has(screen)) return;
		let installed = false;
		if (typeof screen.handleSelectionMouseEvent === "function") {
			installed = true;
			const original = screen.handleSelectionMouseEvent.bind(screen);
			screen.handleSelectionMouseEvent = (event: MouseEventLike): unknown => {
				if (tryConsumeClick(event)) return undefined;
				return original(event);
			};
		}
		installed = installHasOverlayPatch(screen) || installed;
		if (installed) patchedRenderers.add(screen);
	}

	function uninstallRendererPatches(): void {
		const screen = altScreen;
		if (!screen || !patchedRenderers.has(screen)) return;
		// Remove the own-property overrides → prototype methods shine through.
		delete screen.handleSelectionMouseEvent;
		delete (screen as { hasOverlay?: () => boolean }).hasOverlay;
		patchedRenderers.delete(screen);
	}

	// ─── Overlay lifecycle ────────────────────────────────────────

	function syncOverlay(): void {
		const screen = altScreen;
		if (!screen) return;
		const want = screen.mode === "fullscreen";
		if (want && !overlay) {
			const options: OverlayOptions = {
				anchor: "top-left",
				row: 0,
				col: 0,
				width: "100%",
				nonCapturing: true,
			};
			overlay = screen.showOverlay(bar, options);
		} else if (!want && overlay) {
			overlay.hide(); // handle is permanent; recreated on demand
			overlay = null;
		}
	}

	// ─── Events ───────────────────────────────────────────────────

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		// Drop anything derived from a previous transcript. session_shutdown
		// already resets this on the normal paths, but hosts that re-bind the
		// same extension instance (bindExtensions can emit session_start more
		// than once) have no shutdown in between.
		anchorCache = null;
		// Widget factory runs once per session: wires renderer refs, theme,
		// patches, and overlay; the pin itself resolves per paint.
		ctx.ui.setWidget(WIDGET_ID, (tui, theme) => {
			const screen = tui as AltScreen;
			altScreen = screen;
			bar.setTheme(theme);
			installRendererPatches(screen);
			syncOverlay();
			return EMPTY_COMPONENT;
		});
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		ctx.ui.setWidget(WIDGET_ID, undefined);
		uninstallRendererPatches();
		overlay?.hide();
		overlay = null;
		altScreen = undefined;
		bar.reset();
		anchorCache = null;
	});
}
