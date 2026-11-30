import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function makePdf({ withText = true } = {}) {
  const pageText = 'BT /F1 16 Tf 25 740 Td (First line of text.) Tj 0 -22 Td (Second line of text.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R /Names << /Dests 10 0 R >> >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${withText ? '/Font << /F1 11 0 R >>' : ''} >> /Contents 5 0 R >>`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> /Contents 6 0 R >>',
    withText ? `<< /Length ${Buffer.byteLength(pageText)} >>\nstream\n${pageText}\nendstream` :
      '<< /Length 0 >>\nstream\n\nendstream',
    '<< /Length 0 >>\nstream\n\nendstream',
    '<< /Type /Outlines /First 8 0 R /Last 8 0 R /Count 2 >>',
    '<< /Title (<First>) /Parent 7 0 R /First 9 0 R /Last 9 0 R /Count 1 /Dest [3 0 R /Fit] >>',
    '<< /Title (Second) /Parent 8 0 R /Dest (secondPage) >>',
    '<< /Names [(secondPage) [1 /Fit]] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let data = '%PDF-1.7\n';
  const offsets = [0];
  objects.forEach((body, i) => { offsets.push(Buffer.byteLength(data)); data += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(data);
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) data += `${String(offset).padStart(10, '0')} 00000 n \n`;
  data += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(data));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) throw Error('Usage: node tests/fixtures/interaction-pdf.mjs PATH');
  await writeFile(process.argv[2], makePdf(), { flag: 'wx' });
}
