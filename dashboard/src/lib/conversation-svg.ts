const svgNamespace = 'http://www.w3.org/2000/svg';
const xlinkNamespace = 'http://www.w3.org/1999/xlink';
const xmlNamespace = 'http://www.w3.org/XML/1998/namespace';
const namespaceDeclaration = 'http://www.w3.org/2000/xmlns/';
const svgStart = /^\s*(?:<\?xml\s+[^?]*\?>\s*)?<svg(?=[\s/>])/;
const xmlDeclaration = /^<\?xml\s+[^?]*\?>\s*/;
const svgEnd = /<\/svg\s*>$/;
const elements = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'style',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textPath', 'linearGradient', 'radialGradient', 'stop',
  'clipPath', 'mask', 'marker', 'pattern',
  'filter', 'feGaussianBlur', 'feDropShadow', 'feOffset', 'feBlend',
  'feColorMatrix', 'feComponentTransfer', 'feFuncR', 'feFuncG', 'feFuncB', 'feFuncA',
  'feComposite', 'feFlood', 'feMerge', 'feMergeNode',
  'animate', 'animateTransform', 'animateMotion', 'mpath', 'set',
]);
const animationElements = new Set(['animate', 'animateTransform', 'animateMotion', 'set']);
const animatedAttributes = new Set([
  'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height',
  'd', 'points', 'transform', 'opacity', 'fill', 'fill-opacity', 'stroke',
  'stroke-opacity', 'stroke-width', 'stroke-dasharray', 'stroke-dashoffset',
  'visibility', 'display', 'offset', 'stop-color', 'stop-opacity',
]);

export function startsWithSvg(source: string) {
  return svgStart.test(source);
}

function hasOnlyLocalReferences(value: string) {
  const rest = value.replace(/url\(\s*(['"]?)#[\w.:-]+\1\s*\)/gi, '');
  return !/url\s*\(|\\/i.test(rest);
}

function hasLocalCss(css: string) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return hasOnlyLocalReferences(source) &&
    !/@(?!keyframes\b|media\b)|(?:image-set|image|src|paint)\s*\(/i.test(source);
}

function isImageAttribute(attribute: Attr) {
  const { localName, namespaceURI, value } = attribute;
  if (namespaceURI === namespaceDeclaration) return true;
  if (namespaceURI === xmlNamespace) return localName === 'lang' || localName === 'space';
  if (localName === 'href') return (!namespaceURI || namespaceURI === xlinkNamespace) && /^#[\w.:-]+$/.test(value);
  if (namespaceURI || /^(?:on|src)/i.test(localName)) return false;
  return localName === 'style' ? hasLocalCss(value) : hasOnlyLocalReferences(value);
}

function setIntrinsicDimensions(root: Element) {
  const dimensions = ['width', 'height'].map(name => root.getAttribute(name)?.trim());
  if (dimensions.some(value => value && value !== 'auto' && !value.endsWith('%'))) return;

  const viewBox = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (!viewBox || viewBox.length !== 4 || !viewBox.every(Number.isFinite)) return;
  const [, , width, height] = viewBox;
  if (width <= 0 || height <= 0) return;

  // A viewBox supplies a ratio only. An image with no intrinsic dimensions
  // can collapse inside a shrink-to-fit preview button even after decoding.
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(height));
}

export function conversationSvgImage(source: string) {
  if (source.length > 256 * 1024 || !startsWithSvg(source)) return null;
  const markup = source.trim().replace(xmlDeclaration, '');
  if (!svgEnd.test(markup) || /<!DOCTYPE|<\?/i.test(markup)) return null;

  // Parse away from the page and add the SVG namespace to bare markup.
  // Only the validated image can be previewed or exported as SVG.
  const parsed = new DOMParser().parseFromString(`<preview xmlns="${svgNamespace}">${markup}</preview>`, 'image/svg+xml');
  const wrapper = parsed.documentElement;
  const root = wrapper.firstElementChild;
  if (wrapper.localName !== 'preview' || wrapper.childElementCount !== 1 ||
      root?.localName !== 'svg' || wrapper.textContent?.trim() !== root.textContent?.trim()) return null;

  const descendants = root.querySelectorAll('*');
  if (descendants.length > 4000) return null;
  for (const element of [root, ...descendants]) {
    const tag = element.localName;
    if (element.namespaceURI !== svgNamespace || !elements.has(tag) ||
        !Array.from(element.attributes).every(isImageAttribute)) return null;
    if (tag === 'style' && (element.childElementCount || !hasLocalCss(element.textContent ?? ''))) return null;
    if (animationElements.has(tag) && tag !== 'animateMotion' &&
        !animatedAttributes.has(element.getAttribute('attributeName') ?? '')) return null;
  }

  setIntrinsicDimensions(root);
  const name = root.querySelector('title')?.textContent?.trim().slice(0, 120) || 'SVG 图片';
  const mimeType = 'image/svg+xml';
  const serialized = new XMLSerializer().serializeToString(root);
  return {src:`data:${mimeType};charset=utf-8,${encodeURIComponent(serialized)}`, name, mimeType};
}
