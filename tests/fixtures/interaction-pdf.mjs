import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function makePdf({
  withText = true, firstLine = 'First line of text.', withImage = false,
  webUrl = 'HTTPS://EXAMPLE.INVALID:443/references?q=paper&view=full#methods', samePageY = 270,
} = {}) {
  const pageText = `BT /F1 16 Tf 25 275 Td (${firstLine}) Tj 0 -22 Td (Second line of text.) Tj ET`;
  const secondPage = withImage ? '/Image Do' : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R /Names << /Dests 10 0 R >> >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /CropBox [10 20 210 320] /Annots [12 0 R 13 0 R 14 0 R 15 0 R 16 0 R 17 0 R 18 0 R] /Resources << ${withText ? '/Font << /F1 11 0 R >>' : ''} >> /Contents 5 0 R >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /CropBox [30 50 230 350] /Rotate 90 /Resources << ${withImage ? '/XObject << /Image 19 0 R >>' : ''} >> /Contents 6 0 R >>`,
    withText ? `<< /Length ${Buffer.byteLength(pageText)} >>\nstream\n${pageText}\nendstream` :
      '<< /Length 0 >>\nstream\n\nendstream',
    `<< /Length ${secondPage.length} >>\nstream\n${secondPage}\nendstream`,
    '<< /Type /Outlines /First 8 0 R /Last 8 0 R /Count 2 >>',
    '<< /Title (<First>) /Parent 7 0 R /First 9 0 R /Last 9 0 R /Count 1 /Dest [3 0 R /Fit] >>',
    '<< /Title (Second) /Parent 8 0 R /Dest (secondPage) >>',
    '<< /Names [(secondLine) [4 0 R /FitH 260] (secondPage) [1 /Fit]] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /Annot /Subtype /Link /Rect [24 247 150 288] /QuadPoints [24 288 150 288 24 273 150 273 24 266 150 266 24 247 150 247] /Dest [0 /XYZ 40 ${samePageY} 3] >>`,
    '<< /Type /Annot /Subtype /Link /Rect [25 210 130 222] /Dest (secondLine) >>',
    '<< /Type /Annot /Subtype /Link /Rect [25 187 130 200] /Dest [4 0 R /Fit] >>',
    '<< /Type /Annot /Subtype /Link /Rect [25 166 130 180] /A << /S /GoTo /D [4 0 R /FitR 35 65 110 130] >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [25 146 130 159] /Dest (missing) >>',
    `<< /Type /Annot /Subtype /Link /Rect [25 121 130 134] /Contents (Example HTTPS link) /A << /S /URI /URI (${webUrl}) >> >>`,
    '<< /Type /Annot /Subtype /Link /Rect [25 97 130 110] /Contents (Unsupported mail link) /A << /S /URI /URI (mailto:example@example.invalid) >> >>',
  ];
  if (withImage) objects.push('<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n0000\nendstream');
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
