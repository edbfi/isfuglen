import { expect, test } from "bun:test";
import { svgoOptimizer } from "astro/config";

// SVGO 4.1.0 pins css-select to major 6. Exercise its XML adapter through
// Astro while we override that dependency to pick up the domutils fixes.
test("SVG optimization respects visibility and CSS selectors on nested shapes", async () => {
  const optimizer = svgoOptimizer({ plugins: ["removeHiddenElems", "inlineStyles"] });
  const result = await optimizer.optimize(
    `<svg>
      <style>g > circle {display:none} rect + path {fill:red}</style>
      <g visibility="hidden">
        <rect width="8" height="8" visibility="visible"/>
        <path d="M0 0h5v5z" visibility="visible"/>
        <circle r="4" visibility="visible"/>
      </g>
      <g visibility="hidden"><ellipse rx="2" ry="3"/></g>
    </svg>`,
    "shapes.svg",
  );

  expect(result).toMatch(/<path\b[^>]*style="fill:red"/);
  expect(result).not.toContain("<circle");
  expect(result).not.toContain("<ellipse");
});
