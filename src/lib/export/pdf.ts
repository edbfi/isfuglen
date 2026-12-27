import type { DocumentLabels } from "../labels/types";
import type { NewsletterDoc } from "../model/types";
import { footerParts, renderDocumentBody, safeHref } from "../render/html";
import { documentTitle } from "./filename";
import { type FaceKey, faceUrl } from "./fonts";
import type { PaintResult } from "./paint";

/**
 * PDF — docs/PLAN.md §13, docs/pdf-export-options.md.
 *
 * The export does not typeset anything. By the time anyone can click it, the
 * browser has already laid the document out and Paged.js has already paginated
 * it, so every line break, every Danish hyphenation decision and every page
 * break exists as real geometry. `paintStage` reads that geometry and
 * `writePdf` writes the equivalent drawing operators. Danish line breaking is
 * an input, not a problem to solve.
 *
 * `print.css` stays correct and Ctrl+P keeps working, but it is no longer what
 * the export button does. The preview's own degraded path — unpaginated,
 * announced through `preview.fallback` — is unchanged; the export refuses
 * instead, because a single twelve-metre page is worse than an honest error.
 */

/** Exceeding this is treated as a Paged.js failure, not something to wait out. */
export const PAGINATION_BUDGET_MS = 3000;

export type PaginationFailure = "load" | "error" | "timeout";

export type PaginationResult =
  | { ok: true; html: string; pages: number; durationMs: number }
  | { ok: false; reason: PaginationFailure; detail: string; durationMs: number };

export interface PaginateOptions {
  /** The document markup, exactly as the preview renders it. */
  html: string;
  /** The Paged.js stylesheet text; see `src/styles/paged.css`. */
  css: string;
  budgetMs?: number;
  /**
   * Runs against the live, unscaled stage, after the flow has settled and
   * before teardown.
   *
   * The PDF export reads finished geometry rather than recomputing it, and
   * geometry only exists on an attached tree: `Range.getClientRects()` and
   * `getComputedStyle()` both return nothing useful for a detached fragment,
   * and `stage.innerHTML` is a string with no boxes in it.
   *
   * It must be this stage and not the visible preview. `PreviewPane` wraps the
   * sheet in `.preview-scaler` with a `transform: scale(...)`, and every client
   * rect inside a scaled ancestor comes back scaled. The stage is at the
   * origin, at a true 210 mm, and never scaled.
   *
   * Deliberately outside the timeout budget: the budget exists to bound
   * Paged.js, and a painter that needs 400 ms on a long document is not a
   * pagination failure. A visitor that throws does fail the pagination, which
   * is what the export wants — a half-painted PDF is worse than an error.
   */
  visit?: (stage: HTMLElement) => Promise<void>;
}

/**
 * Runs Paged.js over a detached, non-editable clone and returns the paginated
 * markup. Never touches the editor's DOM: Paged.js rewrites what it is given,
 * and typing must never fight the paginator.
 */
export async function paginate(options: PaginateOptions): Promise<PaginationResult> {
  const budget = options.budgetMs ?? PAGINATION_BUDGET_MS;
  const started = performance.now();

  if (typeof document === "undefined") {
    return { ok: false, reason: "load", detail: "No DOM", durationMs: 0 };
  }

  /**
   * Transparent and behind everything, but *at the origin* rather than parked
   * off-viewport.
   *
   * Paged.js resolves the first page's break with point-based queries, which
   * return nothing for a subtree positioned at `left: -20000px`. It then finds
   * no break, fills page one past its box, and lays the whole document out
   * again from the beginning on the next page — so the preview shows the first
   * sections twice. Measured: with the stage at the origin the same document
   * paginates once, correctly.
   *
   * `opacity: 0` keeps layout and client rects intact where `visibility: hidden`
   * would empty the text rects and reintroduce the same failure.
   */
  const stage = document.createElement("div");
  stage.setAttribute("aria-hidden", "true");
  // Property by property, not `cssText`: the Content Security Policy carries
  // style hashes, which makes browsers ignore `'unsafe-inline'` in the same
  // directive, and Chromium reports a violation for a bulk assignment.
  stage.style.position = "absolute";
  stage.style.left = "0";
  stage.style.top = "0";
  stage.style.width = "210mm";
  stage.style.opacity = "0";
  stage.style.zIndex = "-1";
  stage.style.pointerEvents = "none";
  document.body.appendChild(stage);

  const source = document.createElement("div");
  source.innerHTML = options.html;

  // Fonts and images must be settled *before* the flow starts. Paged.js installs
  // a ResizeObserver on every page it emits; a logo that loads or a font that
  // swaps mid-flow triggers a relayout that appends a second, complete rendering
  // after the partial one, and the preview then shows the document twice.
  await settleAssets(source, Math.min(budget, 1500));

  // Paged.js 0.5 reconstructs element parents by data-ref, but its parser
  // only marks descendants of the input. Give it the siblings in a fragment
  // so it never tries to reconstruct the unmarked parsing container.
  const content = document.createDocumentFragment();
  while (source.firstChild) content.appendChild(source.firstChild);

  const collected: CSSStyleSheet[] = [];
  const previous = activeSheets;
  let previewer: Awaited<ReturnType<typeof loadPreviewer>> | undefined;

  try {
    previewer = await loadPreviewer();

    const polisher = (previewer as unknown as { polisher?: PolisherLike }).polisher;
    if (polisher && supportsConstructableSheets()) {
      redirectPolisherToCssom(polisher, collected);
    }

    /**
     * Paged.js installs a `ResizeObserver` on every page so a live document can
     * relayout as it changes. A `ResizeObserver` always fires once on
     * observation, which cancels the in-flight render; `Chunker.flow` then
     * restarts it *without removing the pages already emitted*, and the preview
     * shows the first sections twice.
     *
     * This render is offscreen, one-shot and never resized, so the observer has
     * nothing to react to. Disconnecting each page the moment it is laid out
     * removes the restart entirely.
     */
    previewer.chunker?.on?.("renderedPage", (page) => {
      page.removeListeners?.();
    });

    // `preview` spreads its second argument into `polisher.add(...)`, so it has
    // to be a list. Each entry is either a URL or a `{ name: cssText }` record;
    // passing the text directly avoids a second network request for a
    // stylesheet the bundle already contains.
    const flow = await withTimeout(
      previewer.preview(content, [{ "nl-paged": options.css }], stage),
      budget,
    );

    // The new sheets style the markup about to be swapped in, so the previous
    // run's sheets are only dropped once this one has succeeded.
    activeSheets = collected;
    dropSheets(previous);

    // After the swap, so the visitor reads computed styles from this run's
    // sheets rather than from a previous run's that is about to be dropped.
    await options.visit?.(stage);

    const durationMs = performance.now() - started;
    return { ok: true, html: stage.innerHTML, pages: flow.total ?? countPages(stage), durationMs };
  } catch (error) {
    dropSheets(collected);
    const durationMs = performance.now() - started;
    const reason: PaginationFailure = error instanceof TimeoutError ? "timeout" : "error";
    return { ok: false, reason, detail: String(error), durationMs };
  } finally {
    // The markup has already been captured, so the live pages are only holding
    // observers now. Detaching the stage without shutting them down first makes
    // them fire against a detached tree on the next resize.
    teardown(previewer);
    stage.remove();
  }
}

async function settleAssets(root: HTMLElement, ms: number): Promise<void> {
  const images = [...root.querySelectorAll("img")].map((image) =>
    image.decode().catch(() => undefined),
  );
  const fonts = document.fonts?.ready ?? Promise.resolve();
  const settled = Promise.allSettled([...images, fonts]);
  await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, ms))]);
}

async function loadPreviewer() {
  const { Previewer } = await import("pagedjs");
  return new Previewer();
}

function teardown(
  previewer: { chunker?: { pages?: { destroy?: () => void }[]; stop?: () => void } } | undefined,
): void {
  if (!previewer?.chunker) return;
  try {
    previewer.chunker.stop?.();
    for (const page of previewer.chunker.pages ?? []) page.destroy?.();
  } catch {
    /* Teardown is best effort; a failure here must not fail the pagination. */
  }
}

function countPages(container: HTMLElement): number {
  return container.querySelectorAll(".pagedjs_page").length;
}

/**
 * Paged.js writes the stylesheet it has rewritten into a `<style>` element with
 * text content. The Content Security Policy hashes the inline styles that exist
 * at build time and permits nothing else, and no build-time hash can cover
 * output that does not exist until the preview paginates.
 *
 * So the polisher is redirected through the CSSOM, which CSP does not govern.
 * The alternative was a permissive `style-src`, which is impossible to combine
 * with hashes — browsers ignore `'unsafe-inline'` whenever a hash is present in
 * the same directive.
 *
 * Where constructable stylesheets are unavailable the original behaviour stands,
 * and a CSP that then blocks it takes the documented fallback path (§13.2).
 */
interface PolisherLike {
  insert?: (text: string) => unknown;
}

/** The sheets belonging to the most recent successful pagination. */
let activeSheets: CSSStyleSheet[] = [];

function supportsConstructableSheets(): boolean {
  return (
    typeof CSSStyleSheet !== "undefined" &&
    typeof CSSStyleSheet.prototype.replaceSync === "function" &&
    "adoptedStyleSheets" in Document.prototype
  );
}

function redirectPolisherToCssom(polisher: PolisherLike, collected: CSSStyleSheet[]): void {
  polisher.insert = (text: string) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    collected.push(sheet);
    // Paged.js only ever calls `.remove()` on what this returns.
    return document.createElement("style");
  };
}

function dropSheets(sheets: CSSStyleSheet[]): void {
  if (sheets.length === 0) return;
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
    (sheet) => !sheets.includes(sheet),
  );
}

class TimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(`Exceeded ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/* ---------- the export ---------- */

export interface BuildOptions {
  /** The document's own label pack, as the preview uses. */
  labels: DocumentLabels;
  /** `src/styles/paged.css`, the same text the preview hands to Paged.js. */
  css: string;
  /** Path to the brand SVG, fetched once and converted to paths. */
  logoSrc: string;
  budgetMs?: number;
  /** Injected so a test can supply faces without a server. */
  loadFace?: (face: FaceKey) => Promise<Uint8Array>;
}

export class ExportError extends Error {
  constructor(
    message: string,
    readonly reason: "pagination" | "paint" | "write",
  ) {
    super(message);
    this.name = "ExportError";
  }
}

async function fetchSameOrigin(url: string): Promise<Response> {
  const response = await fetch(url, { credentials: "omit", cache: "force-cache" });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response;
}

async function defaultLoadFace(face: FaceKey): Promise<Uint8Array> {
  return new Uint8Array(await (await fetchSameOrigin(faceUrl(face))).arrayBuffer());
}

/**
 * Paginates the document and paints the result into a PDF.
 *
 * It re-paginates rather than reading the preview's pages. That costs one
 * Paged.js run and buys three things at once: the measurement happens on an
 * unscaled stage rather than inside `.preview-scaler`'s `transform: scale()`,
 * it cannot read a debounced preview that is one edit behind, and the export
 * markup is the non-interactive rendering rather than the click-mapped one.
 */
export async function buildPdf(doc: NewsletterDoc, options: BuildOptions): Promise<Blob> {
  const html = renderDocumentBody(doc, options.labels, { logoSrc: options.logoSrc });

  // Dynamic for the same reason `loadPreviewer` is: `paginate` is imported by
  // the preview and therefore lives in the initial workspace chunk, and nothing
  // the export needs may be dragged in with it.
  const { paintStage } = await import("./paint");

  let painted: PaintResult | undefined;
  let paintError: unknown;

  const result = await paginate({
    html,
    css: options.css,
    budgetMs: options.budgetMs,
    visit: async (stage) => {
      try {
        // The running footer reads two custom properties, exactly as the preview
        // sets them after pagination. They are set here rather than earlier
        // because the page total is not known until the flow has finished.
        const pages = stage.querySelectorAll(".pagedjs_page").length;
        stage.style.setProperty("--nl-footer", JSON.stringify(footerParts(doc).join(" \u00b7 ")));
        stage.style.setProperty("--nl-pages", JSON.stringify(String(pages)));

        painted = await paintStage(stage, {
          safeHref,
          loadSvg: async (source) => (await fetchSameOrigin(source)).text(),
        });
      } catch (error) {
        // Kept rather than rethrown: a paint failure and a Paged.js failure need
        // different messages, and `paginate` reports both as "error".
        paintError = error;
      }
    },
  });

  if (paintError) throw new ExportError(String(paintError), "paint");
  if (!result.ok) {
    throw new ExportError(`Pagination failed (${result.reason}): ${result.detail}`, "pagination");
  }
  if (!painted) throw new ExportError("The painter produced nothing", "paint");

  if (painted.uncovered.length > 0) {
    throw new ExportError(
      `No embedded font covers ${painted.uncovered.map((char) => `"${char}"`).join(", ")}`,
      "write",
    );
  }

  const load = options.loadFace ?? defaultLoadFace;
  const faces = await Promise.all(
    painted.faces.map(async (face) => ({ face, bytes: await load(face) })),
  );

  // Dynamic, for the same reason `loadPreviewer` above is: the writer is a
  // quarter of a megabyte and must never enter the initial workspace chunk.
  const { writePdf } = await import("./write");

  try {
    return await writePdf({
      pages: painted.pages,
      faces,
      title: documentTitle(doc),
      author: doc.meta.organisation?.trim() || undefined,
      language: doc.docLang,
    });
  } catch (error) {
    throw new ExportError(String(error), "write");
  }
}
