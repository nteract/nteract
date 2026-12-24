// The SVG fast path in modern-screenshot serializes the node directly.
// Carry Pele's inherited palette into that standalone SVG, including the
// connector and marker colors, without changing the live editor.
export async function previewDiagram(node: Element, width: number, height: number, scale: number) {
  const { domToCanvas } = await import("modern-screenshot");
  const style = getComputedStyle(node);
  const copy = node.cloneNode(true) as SVGSVGElement;
  for (const key of style) {
    if (key.startsWith("--pele-")) copy.style.setProperty(key, style.getPropertyValue(key));
  }
  return domToCanvas(copy, {
    backgroundColor: style.getPropertyValue("--pele-bg").trim() || "#ffffff",
    width,
    height,
    scale,
  });
}
