// Match the displayed reading across the colored digits and their uncolored unit.
// Ignore nested labels, buttons and other readings, as getByText normally does.
export const reading = (expected: string | RegExp) => (_: string, element: Element | null) => {
  if (!element || element.hasAttribute('data-metric-value')) return false;
  const text = Array.from(element.childNodes)
    .filter(node => node.nodeType === Node.TEXT_NODE || (node instanceof HTMLElement && node.hasAttribute('data-metric-value')))
    .map(node => node.textContent).join('').trim().replace(/\s+/g, ' ');
  return typeof expected === 'string' ? text === expected : expected.test(text);
};
