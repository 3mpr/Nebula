// Capture a still image of what the user shares via the browser's own
// screen/tab picker, OR capture a selected region directly inside a
// Superfission tab (Superfission Lens).

export interface LensRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LensCaptureResult {
	dataUrl: string | null;
	extractedText: string;
	imageAlts: string[];
	pageTitle: string;
	pageUrl: string;
	captureMode: "dom-canvas" | "screen-crop" | "text-only";
}

export const LENS_PRESETS: Record<string, { label: string; prompt: string }> = {
	explain: {
		label: "Explain",
		prompt: "Explain what is shown in this selection clearly and concisely.",
	},
	solve: {
		label: "Solve",
		prompt: "Solve or answer the question or problem shown in this selection step by step.",
	},
	translate: {
		label: "Translate",
		prompt: "Translate any text in this selection into English and explain any helpful context.",
	},
	extract: {
		label: "Extract text",
		prompt: "Transcribe all visible text in this selection accurately, preserving structure.",
	},
	identify: {
		label: "Identify",
		prompt: "Identify what is shown in this selection and give helpful background details.",
	},
};

export async function captureTabImage(): Promise<string> {
	if (!navigator.mediaDevices?.getDisplayMedia) {
		throw new Error("Screen sharing is not available in this browser.");
	}
	const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 1 }, audio: false });
	try {
		const video = document.createElement("video");
		video.muted = true;
		video.playsInline = true;
		video.srcObject = stream;
		await new Promise<void>((resolve, reject) => {
			video.onloadedmetadata = () => resolve();
			video.onerror = () => reject(new Error("Could not read the shared screen."));
		});
		await video.play().catch(() => {});
		const sourceWidth = video.videoWidth || 1;
		const sourceHeight = video.videoHeight || 1;
		const scale = Math.min(1, 1280 / sourceWidth);
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(sourceWidth * scale));
		canvas.height = Math.max(1, Math.round(sourceHeight * scale));
		const context = canvas.getContext("2d");
		if (!context) throw new Error("Image capture is not available in this browser.");
		context.drawImage(video, 0, 0, canvas.width, canvas.height);
		return canvas.toDataURL("image/jpeg", 0.85);
	} finally {
		stream.getTracks().forEach((track) => track.stop());
	}
}

export function buildLensPrompt(
	prompt: string,
	context?: {
		extractedText?: string;
		imageAlts?: string[];
		pageTitle?: string;
		pageUrl?: string;
	},
): string {
	const base = prompt.trim() || "What is shown in this selection?";
	const parts: string[] = [base];
	const title = (context?.pageTitle ?? "").trim().slice(0, 160);
	let host = "";
	if (context?.pageUrl) {
		try {
			host = new URL(context.pageUrl).hostname;
		} catch {
			host = "";
		}
	}
	if (title || host) {
		parts.push(`Page: ${title && host ? `${title} (${host})` : title || host}`);
	}
	const extracted = (context?.extractedText ?? "").trim().slice(0, 2000);
	if (extracted) {
		parts.push(`Selected page text:\n"""\n${extracted}\n"""`);
	}
	const alts = (context?.imageAlts ?? [])
		.map((item) => item.trim())
		.filter(Boolean)
		.slice(0, 8);
	if (alts.length) {
		parts.push(`Selected image labels: ${alts.join(" | ")}`);
	}
	return parts.join("\n\n");
}

function rectsIntersect(
	a: { left: number; top: number; right: number; bottom: number },
	b: LensRect,
): boolean {
	const bRight = b.x + b.width;
	const bBottom = b.y + b.height;
	return a.right > b.x && a.left < bRight && a.bottom > b.y && a.top < bBottom;
}

function rectContains(
	outer: LensRect,
	inner: { left: number; top: number; right: number; bottom: number },
): boolean {
	return (
		inner.left >= outer.x - 2 &&
		inner.top >= outer.y - 2 &&
		inner.right <= outer.x + outer.width + 2 &&
		inner.bottom <= outer.y + outer.height + 2
	);
}

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK"]);
const MEDIA_TAGS = new Set(["IMG", "VIDEO", "CANVAS", "SVG", "FIGURE", "PICTURE", "MATH", "TABLE", "PRE", "CODE"]);
const CONTENT_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "P", "LI", "BLOCKQUOTE", "ARTICLE", "SECTION", "A", "BUTTON", "TD", "TH", "SPAN", "DIV"]);

function isElementVisible(el: Element, win: Window | null): boolean {
	if (!win || typeof win.getComputedStyle !== "function") return true;
	try {
		const cs = win.getComputedStyle(el);
		if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
		const opacity = Number.parseFloat(cs.opacity || "1");
		if (Number.isFinite(opacity) && opacity <= 0.01) return false;
		return true;
	} catch {
		return true;
	}
}

function clampRect(rect: LensRect, maxW: number, maxH: number): LensRect {
	const x = Math.max(0, Math.min(maxW, rect.x));
	const y = Math.max(0, Math.min(maxH, rect.y));
	const width = Math.max(0, Math.min(maxW - x, rect.width));
	const height = Math.max(0, Math.min(maxH - y, rect.height));
	return { x, y, width, height };
}

/**
 * Finds the best visual target under a click point (tap-to-select in Lens mode).
 */
export function findLensElementAtPoint(
	doc: Document,
	x: number,
	y: number,
	viewportWidth: number,
	viewportHeight: number,
): LensRect | null {
	const win = doc.defaultView;
	const stack: Element[] = [];
	try {
		if (typeof doc.elementsFromPoint === "function") {
			stack.push(...doc.elementsFromPoint(x, y));
		} else if (typeof doc.elementFromPoint === "function") {
			const hit = doc.elementFromPoint(x, y);
			if (hit) stack.push(hit);
		}
	} catch {
		return null;
	}
	const maxArea = Math.max(1, viewportWidth * viewportHeight * 0.82);

	const pickFrom = (allowed: Set<string>): LensRect | null => {
		for (const el of stack) {
			const tag = (el.tagName || "").toUpperCase();
			if (tag === "HTML" || tag === "BODY" || SKIP_TAGS.has(tag)) continue;
			if (!allowed.has(tag) || !isElementVisible(el, win)) continue;
			const box = el.getBoundingClientRect();
			if (box.width < 16 || box.height < 14) continue;
			if (box.width * box.height > maxArea) continue;
			const clamped = clampRect(
				{ x: box.left - 4, y: box.top - 4, width: box.width + 8, height: box.height + 8 },
				viewportWidth,
				viewportHeight,
			);
			if (clamped.width >= 16 && clamped.height >= 14) return clamped;
		}
		return null;
	};

	return pickFrom(MEDIA_TAGS) ?? pickFrom(CONTENT_TAGS);
}

/**
 * Extracts visible text and image labels inside the dragged Lens rectangle.
 */
export function extractSelectionContext(
	doc: Document,
	rect: LensRect,
): { extractedText: string; imageAlts: string[] } {
	const root = doc.body ?? doc.documentElement;
	if (!root || rect.width < 2 || rect.height < 2) {
		return { extractedText: "", imageAlts: [] };
	}
	const win = doc.defaultView;
	const chunks: string[] = [];
	let totalLen = 0;
	const MAX_CHARS = 2200;

	const appendText = (raw: string) => {
		const cleaned = raw.replace(/\s+/g, " ").trim();
		if (!cleaned || totalLen >= MAX_CHARS) return;
		const slice = cleaned.slice(0, MAX_CHARS - totalLen);
		chunks.push(slice);
		totalLen += slice.length + 1;
	};

	try {
		const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
		let node: Node | null;
		let inspected = 0;
		while ((node = walker.nextNode()) && totalLen < MAX_CHARS && inspected < 4000) {
			inspected++;
			const value = node.nodeValue ?? "";
			if (!value.trim()) continue;
			const parent = node.parentElement;
			if (!parent) continue;
			const tag = (parent.tagName || "").toUpperCase();
			if (SKIP_TAGS.has(tag) || !isElementVisible(parent, win)) continue;

			let bounds: { left: number; top: number; right: number; bottom: number } | null = null;
			let range: Range | null = null;
			try {
				range = doc.createRange();
				range.selectNodeContents(node);
				const r = range.getBoundingClientRect();
				if (r && (r.width > 0 || r.height > 0)) bounds = r;
			} catch {
				bounds = null;
			}
			if (!bounds) {
				const pr = parent.getBoundingClientRect();
				if (pr.width <= 0 && pr.height <= 0) continue;
				bounds = pr;
			}
			if (!rectsIntersect(bounds, rect)) continue;

			if (rectContains(rect, bounds) || !range || value.length <= 40) {
				appendText(value);
				continue;
			}

			// Partially intersecting long text node: collect only words whose
			// range rect overlaps the selection box.
			const words: string[] = [];
			const wordRe = /\S+/g;
			let match: RegExpExecArray | null;
			let tokenCount = 0;
			while ((match = wordRe.exec(value)) && tokenCount < 400) {
				tokenCount++;
				try {
					range.setStart(node, match.index);
					range.setEnd(node, match.index + match[0].length);
					const wr = range.getBoundingClientRect();
					if (wr && (wr.width > 0 || wr.height > 0) && rectsIntersect(wr, rect)) {
						words.push(match[0]);
					}
				} catch {
					words.push(match[0]);
				}
			}
			if (words.length) appendText(words.join(" "));
		}
	} catch {
		// Fall through with whatever text was extracted.
	}

	const alts: string[] = [];
	const seenAlts = new Set<string>();
	try {
		for (const el of Array.from(root.querySelectorAll("img[alt], [aria-label], annotation"))) {
			if (alts.length >= 12) break;
			if (!isElementVisible(el, win)) continue;
			const box = el.getBoundingClientRect();
			if (box.width <= 0 && box.height <= 0) continue;
			if (!rectsIntersect(box, rect)) continue;
			const label = (
				el.getAttribute("alt") ??
				el.getAttribute("aria-label") ??
				el.textContent ??
				""
			)
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 180);
			if (label && !seenAlts.has(label)) {
				seenAlts.add(label);
				alts.push(label);
			}
		}
	} catch {}

	return {
		extractedText: chunks.join(" ").trim().slice(0, MAX_CHARS),
		imageAlts: alts,
	};
}

function isTransparentColor(color: string | null | undefined): boolean {
	if (!color) return true;
	const c = color.trim().toLowerCase();
	return c === "" || c === "transparent" || c === "rgba(0, 0, 0, 0)" || c === "rgba(0,0,0,0)";
}

function drawRoundedRectPath(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	w: number,
	h: number,
	r: number,
): void {
	const radius = Math.max(0, Math.min(r, w / 2, h / 2));
	ctx.beginPath();
	if (radius <= 0.5) {
		ctx.rect(x, y, w, h);
		return;
	}
	ctx.moveTo(x + radius, y);
	ctx.arcTo(x + w, y, x + w, y + h, radius);
	ctx.arcTo(x + w, y + h, x, y + h, radius);
	ctx.arcTo(x, y + h, x, y, radius);
	ctx.arcTo(x, y, x + w, y, radius);
	ctx.closePath();
}

function computeObjectFitRect(
	natW: number,
	natH: number,
	boxX: number,
	boxY: number,
	boxW: number,
	boxH: number,
	fit: string,
): { sx: number; sy: number; sw: number; sh: number; dx: number; dy: number; dw: number; dh: number } {
	if (fit === "contain" || (fit === "scale-down" && (natW > boxW || natH > boxH))) {
		const ratio = Math.min(boxW / natW, boxH / natH);
		const dw = natW * ratio;
		const dh = natH * ratio;
		return {
			sx: 0, sy: 0, sw: natW, sh: natH,
			dx: boxX + (boxW - dw) / 2,
			dy: boxY + (boxH - dh) / 2,
			dw, dh,
		};
	}
	if (fit === "cover") {
		const ratio = Math.max(boxW / natW, boxH / natH);
		const sw = boxW / ratio;
		const sh = boxH / ratio;
		return {
			sx: (natW - sw) / 2,
			sy: (natH - sh) / 2,
			sw, sh,
			dx: boxX, dy: boxY, dw: boxW, dh: boxH,
		};
	}
	return { sx: 0, sy: 0, sw: natW, sh: natH, dx: boxX, dy: boxY, dw: boxW, dh: boxH };
}

function createTaintGuard(): (source: CanvasImageSource) => boolean {
	try {
		const scratch = document.createElement("canvas");
		scratch.width = 1;
		scratch.height = 1;
		const sctx = scratch.getContext("2d", { willReadFrequently: true });
		if (!sctx) return () => false;
		return (source: CanvasImageSource) => {
			try {
				sctx.clearRect(0, 0, 1, 1);
				sctx.drawImage(source, 0, 0, 1, 1);
				sctx.getImageData(0, 0, 1, 1);
				return true;
			} catch {
				return false;
			}
		};
	} catch {
		return () => false;
	}
}

function loadInlineSvgImage(svgEl: SVGElement, width: number, height: number): Promise<HTMLImageElement | null> {
	return new Promise((resolve) => {
		try {
			// Skip SVGs containing foreignObject or external image hrefs so the
			// rendered canvas is never tainted in Chrome.
			if (svgEl.querySelector("foreignObject, foreignobject")) {
				resolve(null);
				return;
			}
			for (const img of Array.from(svgEl.querySelectorAll("image"))) {
				const href = img.getAttribute("href") ?? img.getAttribute("xlink:href") ?? "";
				if (href && !href.startsWith("data:")) {
					resolve(null);
					return;
				}
			}
			const clone = svgEl.cloneNode(true) as SVGElement;
			clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
			clone.setAttribute("width", String(Math.max(1, Math.round(width))));
			clone.setAttribute("height", String(Math.max(1, Math.round(height))));
			const serialized = new XMLSerializer().serializeToString(clone);
			if (serialized.length > 150000) {
				resolve(null);
				return;
			}
			const img = new Image();
			const timer = setTimeout(() => {
				img.onload = null;
				img.onerror = null;
				resolve(null);
			}, 150);
			img.onload = () => {
				clearTimeout(timer);
				resolve(img);
			};
			img.onerror = () => {
				clearTimeout(timer);
				resolve(null);
			};
			img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
		} catch {
			resolve(null);
		}
	});
}

function drawTextLines(
	ctx: CanvasRenderingContext2D,
	doc: Document,
	textNode: Node,
	cs: CSSStyleDeclaration,
	selection: LensRect,
): void {
	const raw = textNode.nodeValue ?? "";
	if (!raw.trim()) return;
	const fontSize = cs.fontSize || "14px";
	const fontWeight = cs.fontWeight || "400";
	const fontStyle = cs.fontStyle || "normal";
	const fontFamily = cs.fontFamily || "sans-serif";
	ctx.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
	ctx.fillStyle = isTransparentColor(cs.color) ? "#111111" : cs.color;
	ctx.textBaseline = "top";

	try {
		const range = doc.createRange();
		const wordRe = /\S+/g;
		let match: RegExpExecArray | null;
		let drawn = 0;
		while ((match = wordRe.exec(raw)) && drawn < 350) {
			drawn++;
			range.setStart(textNode, match.index);
			range.setEnd(textNode, match.index + match[0].length);
			const wr = range.getBoundingClientRect();
			if (!wr || wr.width <= 0 || wr.height <= 0) continue;
			if (!rectsIntersect(wr, selection)) continue;
			ctx.fillText(match[0], wr.left, wr.top);
		}
	} catch {
		const parent = textNode.parentElement;
		if (parent) {
			const pr = parent.getBoundingClientRect();
			if (rectsIntersect(pr, selection)) {
				ctx.fillText(raw.trim().slice(0, 120), pr.left, pr.top);
			}
		}
	}
}

/**
 * Renders the selected viewport region of a same-origin tab document onto an
 * untainted 2D canvas without using <foreignObject> or triggering a browser
 * screen-share picker.
 */
export async function renderSelectionToCanvas(
	doc: Document,
	win: Window,
	rect: LensRect,
): Promise<string | null> {
	const root = doc.body ?? doc.documentElement;
	if (!root || rect.width < 4 || rect.height < 4) return null;
	let canvas: HTMLCanvasElement;
	let ctx: CanvasRenderingContext2D | null;
	try {
		canvas = document.createElement("canvas");
		const dpr = Math.min(
			2,
			win.devicePixelRatio || 1,
			1280 / Math.max(1, rect.width),
			1280 / Math.max(1, rect.height),
		);
		canvas.width = Math.max(1, Math.round(rect.width * dpr));
		canvas.height = Math.max(1, Math.round(rect.height * dpr));
		ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.scale(dpr, dpr);
		ctx.translate(-rect.x, -rect.y);
	} catch {
		return null;
	}

	// Base background color.
	let baseBg = "#ffffff";
	try {
		const bodyBg = doc.body ? win.getComputedStyle(doc.body).backgroundColor : "";
		const htmlBg = doc.documentElement ? win.getComputedStyle(doc.documentElement).backgroundColor : "";
		if (!isTransparentColor(bodyBg)) baseBg = bodyBg;
		else if (!isTransparentColor(htmlBg)) baseBg = htmlBg;
	} catch {}
	ctx.fillStyle = baseBg;
	ctx.fillRect(rect.x, rect.y, rect.width, rect.height);

	const canDraw = createTaintGuard();
	const pendingSvgs: Array<{ el: SVGElement; box: DOMRect }> = [];
	const elements = root.querySelectorAll("*");
	let painted = 0;

	for (let i = 0; i < elements.length && painted < 2500; i++) {
		const el = elements[i];
		const tag = (el.tagName || "").toUpperCase();
		if (SKIP_TAGS.has(tag)) continue;
		// Skip descendants of SVG (handled as whole SVG elements).
		if (el.namespaceURI === "http://www.w3.org/2000/svg" && tag !== "SVG") continue;

		let box: DOMRect;
		try {
			box = el.getBoundingClientRect();
		} catch {
			continue;
		}
		if (box.width <= 0 || box.height <= 0 || !rectsIntersect(box, rect)) continue;

		let cs: CSSStyleDeclaration;
		try {
			cs = win.getComputedStyle(el);
		} catch {
			continue;
		}
		if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") continue;
		const opacity = Number.parseFloat(cs.opacity || "1");
		if (Number.isFinite(opacity) && opacity <= 0.01) continue;
		painted++;

		ctx.save();
		if (Number.isFinite(opacity) && opacity < 0.99) ctx.globalAlpha = opacity;

		const radius = Number.parseFloat(cs.borderTopLeftRadius || "0") || 0;
		if (!isTransparentColor(cs.backgroundColor)) {
			drawRoundedRectPath(ctx, box.left, box.top, box.width, box.height, radius);
			ctx.fillStyle = cs.backgroundColor;
			ctx.fill();
		}

		const borderW = Number.parseFloat(cs.borderTopWidth || "0") || 0;
		if (borderW > 0 && cs.borderTopStyle !== "none" && !isTransparentColor(cs.borderTopColor)) {
			drawRoundedRectPath(ctx, box.left, box.top, box.width, box.height, radius);
			ctx.lineWidth = Math.min(borderW, 8);
			ctx.strokeStyle = cs.borderTopColor;
			ctx.stroke();
		}

		if (tag === "IMG") {
			const img = el as HTMLImageElement;
			if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0 && canDraw(img)) {
				const fit = computeObjectFitRect(
					img.naturalWidth,
					img.naturalHeight,
					box.left,
					box.top,
					box.width,
					box.height,
					cs.objectFit || "fill",
				);
				try {
					if (radius > 0.5) {
						drawRoundedRectPath(ctx, box.left, box.top, box.width, box.height, radius);
						ctx.clip();
					}
					ctx.drawImage(img, fit.sx, fit.sy, fit.sw, fit.sh, fit.dx, fit.dy, fit.dw, fit.dh);
				} catch {}
			}
		} else if (tag === "CANVAS") {
			const srcCanvas = el as HTMLCanvasElement;
			if (srcCanvas.width > 0 && srcCanvas.height > 0 && canDraw(srcCanvas)) {
				try {
					ctx.drawImage(srcCanvas, box.left, box.top, box.width, box.height);
				} catch {}
			}
		} else if (tag === "VIDEO") {
			const video = el as HTMLVideoElement;
			if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && canDraw(video)) {
				try {
					ctx.drawImage(video, box.left, box.top, box.width, box.height);
				} catch {}
			}
		} else if (tag === "SVG" && pendingSvgs.length < 12) {
			pendingSvgs.push({ el: el as unknown as SVGElement, box });
		}

		// Paint direct child text nodes of this element.
		for (let c = 0; c < el.childNodes.length; c++) {
			const child = el.childNodes[c];
			if (child.nodeType === 3) {
				drawTextLines(ctx, doc, child, cs, rect);
			}
		}
		ctx.restore();
	}

	if (pendingSvgs.length) {
		const loaded = await Promise.all(
			pendingSvgs.map(({ el, box }) => loadInlineSvgImage(el, box.width, box.height)),
		);
		for (let i = 0; i < loaded.length; i++) {
			const img = loaded[i];
			const { box } = pendingSvgs[i];
			if (img && canDraw(img)) {
				try {
					ctx.drawImage(img, box.left, box.top, box.width, box.height);
				} catch {}
			}
		}
	}

	try {
		return canvas.toDataURL("image/jpeg", 0.88);
	} catch {
		return null;
	}
}

/**
 * Captures a selected region directly from an active Superfission tab iframe
 * (DOM-to-canvas image + extracted visible text/labels) with zero browser
 * screen-share popups.
 */
export async function captureLensSelection(
	iframe: HTMLIFrameElement,
	stageEl: HTMLElement,
	stageRect: LensRect,
	meta: { pageTitle: string; pageUrl: string },
): Promise<LensCaptureResult> {
	let doc: Document | null = null;
	let win: Window | null = null;
	try {
		doc = iframe.contentDocument;
		win = iframe.contentWindow;
	} catch {
		doc = null;
		win = null;
	}
	if (!doc || !win) {
		return {
			dataUrl: null,
			extractedText: "",
			imageAlts: [],
			pageTitle: meta.pageTitle,
			pageUrl: meta.pageUrl,
			captureMode: "text-only",
		};
	}

	// Translate stage-relative rect into iframe-viewport coordinates.
	let localRect = stageRect;
	try {
		const sBox = stageEl.getBoundingClientRect();
		const iBox = iframe.getBoundingClientRect();
		const dx = iBox.left - sBox.left;
		const dy = iBox.top - sBox.top;
		localRect = clampRect(
			{
				x: stageRect.x - dx,
				y: stageRect.y - dy,
				width: stageRect.width,
				height: stageRect.height,
			},
			Math.max(1, iBox.width || win.innerWidth || stageRect.width),
			Math.max(1, iBox.height || win.innerHeight || stageRect.height),
		);
	} catch {}

	const { extractedText, imageAlts } = extractSelectionContext(doc, localRect);
	const dataUrl = await renderSelectionToCanvas(doc, win, localRect);
	return {
		dataUrl,
		extractedText,
		imageAlts,
		pageTitle: meta.pageTitle || doc.title || "",
		pageUrl: meta.pageUrl,
		captureMode: dataUrl ? "dom-canvas" : "text-only",
	};
}

/**
 * Pixel-perfect HD screen crop using Chrome's current-tab capture + Region
 * Capture (CropTarget.fromElement) when supported, cropped cleanly to the
 * user's dragged Lens rectangle.
 */
export async function captureScreenRegion(
	stageEl: HTMLElement,
	stageRect: LensRect,
): Promise<string> {
	if (!navigator.mediaDevices?.getDisplayMedia) {
		throw new Error("Screen capture is not available in this browser.");
	}
	const options = {
		video: { frameRate: 1 },
		audio: false,
		preferCurrentTab: true,
		selfBrowserSurface: "include",
	} as DisplayMediaStreamOptions;
	const stream = await navigator.mediaDevices.getDisplayMedia(options);
	try {
		const [track] = stream.getVideoTracks();
		let croppedToStage = false;
		const settings = track?.getSettings?.() as { displaySurface?: string } | undefined;
		const CropTargetApi = (globalThis as unknown as {
			CropTarget?: { fromElement?: (el: Element) => Promise<unknown> };
		}).CropTarget;
		const cropTrack = track as unknown as { cropTo?: (target: unknown) => Promise<void> } | undefined;
		if (
			settings?.displaySurface === "browser" &&
			typeof CropTargetApi?.fromElement === "function" &&
			typeof cropTrack?.cropTo === "function"
		) {
			try {
				const target = await CropTargetApi.fromElement(stageEl);
				await cropTrack.cropTo(target);
				croppedToStage = true;
			} catch {
				croppedToStage = false;
			}
		}

		const video = document.createElement("video");
		video.muted = true;
		video.playsInline = true;
		video.srcObject = stream;
		await new Promise<void>((resolve, reject) => {
			video.onloadedmetadata = () => resolve();
			video.onerror = () => reject(new Error("Could not read the captured frame."));
		});
		await video.play().catch(() => {});
		if (croppedToStage) {
			// Give the cropped track one frame to settle at the new dimensions.
			await new Promise((resolve) => setTimeout(resolve, 120));
		}

		const vw = video.videoWidth || 1;
		const vh = video.videoHeight || 1;
		const sBox = stageEl.getBoundingClientRect();
		let sx = 0;
		let sy = 0;
		let sw = vw;
		let sh = vh;

		if (croppedToStage && sBox.width > 0 && sBox.height > 0) {
			sx = Math.max(0, Math.round((stageRect.x / sBox.width) * vw));
			sy = Math.max(0, Math.round((stageRect.y / sBox.height) * vh));
			sw = Math.max(1, Math.min(vw - sx, Math.round((stageRect.width / sBox.width) * vw)));
			sh = Math.max(1, Math.min(vh - sy, Math.round((stageRect.height / sBox.height) * vh)));
		} else if (
			settings?.displaySurface === "browser" &&
			window.innerWidth > 0 &&
			window.innerHeight > 0
		) {
			const rx = (sBox.left + stageRect.x) / window.innerWidth;
			const ry = (sBox.top + stageRect.y) / window.innerHeight;
			const rw = stageRect.width / window.innerWidth;
			const rh = stageRect.height / window.innerHeight;
			sx = Math.max(0, Math.round(rx * vw));
			sy = Math.max(0, Math.round(ry * vh));
			sw = Math.max(1, Math.min(vw - sx, Math.round(rw * vw)));
			sh = Math.max(1, Math.min(vh - sy, Math.round(rh * vh)));
		}

		const scale = Math.min(1, 1280 / Math.max(sw, sh));
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(sw * scale));
		canvas.height = Math.max(1, Math.round(sh * scale));
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Image capture is not available in this browser.");
		ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
		return canvas.toDataURL("image/jpeg", 0.9);
	} finally {
		stream.getTracks().forEach((track) => track.stop());
	}
}
