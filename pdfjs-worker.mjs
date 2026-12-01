import { installUrlParse } from './pdfjs-url-compat.mjs';

// The same entry point runs in a dedicated worker and in PDF.js's fallback.
installUrlParse();
export { WorkerMessageHandler } from './pdfjs/pdf.worker.mjs';
