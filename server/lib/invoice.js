// A small PDF writer for order invoices - no library needed.
// It draws text and thin lines on A4 pages with the two fonts every PDF reader has built in
// (Helvetica and Helvetica-Bold), so the file is a few kilobytes and opens everywhere.
//
// Limits (on purpose, to stay small): Latin text only. The rupee sign and letters outside
// Western European are not in those built-in fonts, so amounts are written "Rs. 1,250" and any
// other unsupported character becomes "?".

const PAGE_W = 595.28; // A4 in points (1/72 inch)
const PAGE_H = 841.89;
const MARGIN = 48;

// Widths of Helvetica's characters 32..126 in 1/1000 of the font size (from the font's metrics).
const WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

/** Keeps only what the built-in fonts can draw (Latin-1), with a few friendly replacements. */
export function pdfSafe(value) {
  return String(value ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
    .replace(/\s+/g, ' ')
    .replace(/[^\x20-\x7E\xA1-\xFF]/g, '?')
    .trim();
}

const textWidth = (s, size) => [...s].reduce((w, ch) => w + (WIDTHS[ch.charCodeAt(0) - 32] ?? 556), 0) * size / 1000;
const escapePdf = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
const num = (n) => Number(n.toFixed(2)).toString();

/** "1250" -> "Rs. 1,250" (Indian digit grouping). */
export const rupees = (n) => `Rs. ${Number(n).toLocaleString('en-IN')}`;

/** Breaks text into lines no wider than `maxWidth`. */
function wrap(text, size, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (line && textWidth(next, size) > maxWidth) { lines.push(line); line = word; } else line = next;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

/** Collects drawing commands page by page; `y` is measured from the top of the page. */
function createDoc() {
  const pages = [[]];
  const page = () => pages[pages.length - 1];
  return {
    pages,
    newPage() { pages.push([]); },
    text(str, x, y, { size = 10, bold = false, align = 'left', grey = false } = {}) {
      const s = pdfSafe(str);
      if (!s) return;
      const w = textWidth(s, size);
      const left = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
      page().push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${grey ? '0.45' : '0.15'} g ${num(left)} ${num(PAGE_H - y)} Td (${escapePdf(s)}) Tj ET`);
    },
    line(x1, y, x2, { grey = 0.75, width = 0.6 } = {}) {
      page().push(`${grey} G ${width} w ${num(x1)} ${num(PAGE_H - y)} m ${num(x2)} ${num(PAGE_H - y)} l S`);
    },
  };
}

/** Turns the collected pages into the bytes of a PDF file. */
function render(doc) {
  const objects = []; // objects[i] is PDF object number i + 1
  const add = (body) => { objects.push(body); return objects.length; };
  const catalogId = add(null);
  const pagesId = add(null);
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids = [];
  for (const commands of doc.pages) {
    const stream = Buffer.from(commands.join('\n'), 'latin1');
    const contentId = add(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, 'latin1'), stream, Buffer.from('\nendstream', 'latin1')]));
    kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${contentId} 0 R >>`));
  }
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  const parts = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [];
  let length = parts[0].length;
  objects.forEach((body, i) => {
    offsets.push(length);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'), Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(chunk);
    length += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${length}\n%%EOF\n`].join('');
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

/**
 * Builds the invoice for one order. `order` is a row from the orders table; `store` is the store
 * section of the catalogue. Returns a Buffer holding the PDF.
 */
export function buildInvoicePdf({ order, store, issuedAt = new Date() }) {
  const doc = createDoc();
  const right = PAGE_W - MARGIN;
  const dateOf = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
  let items = [];
  try { items = JSON.parse(order.items_json); } catch { /* an order always has items; keep going */ }

  // Header
  doc.text(store.name || 'Bunayi Baby', MARGIN, 64, { size: 22, bold: true });
  doc.text('Handmade crochet, made with love', MARGIN, 82, { size: 10, grey: true });
  doc.text('INVOICE', right, 64, { size: 22, bold: true, align: 'right' });
  doc.text(`Invoice no. ${order.ref}`, right, 82, { align: 'right' });
  doc.text(`Order date: ${dateOf(order.created_at)}`, right, 96, { align: 'right', grey: true });
  doc.text(`Invoice date: ${dateOf(issuedAt)}`, right, 110, { align: 'right', grey: true });
  doc.line(MARGIN, 126, right);

  // Customer
  let y = 150;
  doc.text('BILLED AND SHIPPED TO', MARGIN, y, { size: 8, bold: true, grey: true });
  y += 16;
  doc.text(order.name, MARGIN, y, { size: 11, bold: true });
  for (const part of [order.line1, order.line2, `${order.city}, ${order.state} ${order.pincode}`, `Phone: ${order.phone}`, order.email]) {
    if (!pdfSafe(part)) continue;
    for (const l of wrap(pdfSafe(part), 10, 300)) { y += 14; doc.text(l, MARGIN, y); }
  }
  doc.text('PAYMENT', right, 150, { size: 8, bold: true, grey: true, align: 'right' });
  doc.text(order.mode === 'razorpay' ? 'Paid online (Razorpay)' : 'Order request', right, 166, { align: 'right' });
  if (order.razorpay_payment_id) doc.text(`Payment ID: ${order.razorpay_payment_id}`, right, 180, { align: 'right', grey: true });

  // Items table: Item | Qty | Price | Amount
  const col = { qty: 372, price: 460, amount: right };
  const tableHead = (top) => {
    doc.text('ITEM', MARGIN, top, { size: 8, bold: true, grey: true });
    doc.text('QTY', col.qty, top, { size: 8, bold: true, grey: true, align: 'right' });
    doc.text('PRICE', col.price, top, { size: 8, bold: true, grey: true, align: 'right' });
    doc.text('AMOUNT', col.amount, top, { size: 8, bold: true, grey: true, align: 'right' });
    doc.line(MARGIN, top + 8, right);
    return top + 26;
  };
  y = tableHead(Math.max(y + 36, 250));
  for (const l of items) {
    const title = pdfSafe(`${l.name}${l.variantLabel ? ` (${l.variantLabel})` : ''}`);
    const lines = wrap(title, 10, col.qty - MARGIN - 50);
    const height = lines.length * 14 + (l.subtitle ? 12 : 0) + 10;
    if (y + height > PAGE_H - 150) { doc.newPage(); y = tableHead(64); }
    doc.text(String(l.qty), col.qty, y, { align: 'right' });
    doc.text(rupees(l.unitPrice), col.price, y, { align: 'right' });
    doc.text(rupees(l.lineTotal), col.amount, y, { align: 'right' });
    lines.forEach((t, i) => doc.text(t, MARGIN, y + i * 14));
    y += lines.length * 14;
    if (l.subtitle) { doc.text(l.subtitle, MARGIN, y - 2, { size: 8, grey: true }); y += 12; }
    doc.line(MARGIN, y - 4, right, { grey: 0.9, width: 0.4 });
    y += 10;
  }

  // Totals
  if (y + 110 > PAGE_H - 60) { doc.newPage(); y = 64; }
  y += 8;
  const totalRow = (label, value, opts = {}) => {
    doc.text(label, col.price, y, { align: 'right', ...opts });
    doc.text(value, col.amount, y, { align: 'right', ...opts });
    y += opts.size ? 22 : 16;
  };
  totalRow('Subtotal', rupees(order.subtotal));
  totalRow('Shipping', order.shipping ? rupees(order.shipping) : 'Free');
  doc.line(col.qty, y - 4, right);
  y += 10;
  totalRow('Total', rupees(order.total), { size: 13, bold: true });

  // Footer
  y += 24;
  doc.text('Thank you for supporting handmade!', MARGIN, y, { size: 11, bold: true });
  y += 16;
  if (store.contactEmail) { doc.text(`Questions about this order? Write to ${store.contactEmail} and mention ${order.ref}.`, MARGIN, y, { grey: true }); y += 14; }
  doc.text('Each piece is handmade, so small differences from the photographs are natural.', MARGIN, y, { grey: true });

  return render(doc);
}
