/** Supply the URL parser PDF.js uses in runtimes that only have the constructor. */
export function installUrlParse() {
  if (typeof URL.parse === 'function') return;
  Object.defineProperty(URL, 'parse', {
    configurable: true,
    writable: true,
    value(input, base) {
      try {
        return new URL(input, base);
      } catch {
        return null;
      }
    },
  });
}
