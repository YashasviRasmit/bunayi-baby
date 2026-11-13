// Icons and hand-drawn doodles. All static, trusted markup (no user data ever goes in here).
import { raw } from './lib.js';

const PATHS = {
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  user: '<circle cx="12" cy="8" r="3.8"/><path d="M4.5 20c.8-3.8 3.7-5.8 7.5-5.8s6.700 2 7.500 5.800"/>',
  heart: '<path d="M12 20s-7.500-4.600-7.500-10.200A4.300 4.300 0 0 1 12 7.200a4.300 4.300 0 0 1 7.500 2.600C19.500 15.400 12 20 12 20Z"/>',
  bag: '<path d="M5 8h14l-1 12H6L5 8Z"/><path d="M9 8V6.500a3 3 0 0 1 6 0V8"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h10"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  plus: '<path d="M12 5.500v13M5.500 12h13"/>',
  minus: '<path d="M5.500 12h13"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  check: '<path d="m5 12.500 4.500 4.500L19 7.500"/>',
  star: '<path fill="currentColor" stroke="none" d="m12 3.500 2.600 5.400 5.900.800-4.300 4.100 1.100 5.800L12 16.800l-5.300 2.800 1.100-5.800-4.300-4.100 5.900-.800L12 3.500Z"/>',
  hand: '<path d="M12 20s-6.500-3.800-6.500-8.600A3.600 3.600 0 0 1 12 9.200a3.600 3.600 0 0 1 6.500 2.200C18.500 16.200 12 20 12 20Z"/><path d="M4 5.500c2-1.500 4-1.500 6 0M14 5.500c2-1.500 4-1.500 6 0"/>',
  sparkle: '<path d="M12 3.500c.600 4.300 2.200 6 6.500 6.500-4.300.600-5.900 2.200-6.500 6.500-.600-4.300-2.200-5.900-6.500-6.500 4.300-.500 5.900-2.200 6.500-6.500Z"/><path d="M18.500 16v4M16.500 18h4"/>',
  gift: '<rect x="4.500" y="10" width="15" height="10" rx="1.500"/><path d="M3.500 7h17v3h-17zM12 7v13M12 7c-1.500-3.500-5.500-3.500-5 0M12 7c1.500-3.500 5.500-3.500 5 0"/>',
  yarn: '<circle cx="11" cy="11" r="7"/><path d="M5.500 8c3 .500 7 3 9 8M4.200 12c3 0 6.500 2 8 6M9 4.300c3 1.500 6 5 7 9M16 16.500c1 2.500 3 3 5 2.500"/>',
  truck: '<path d="M3 6.500h11v10H3zM14 10h4l3 3v3.500h-7"/><circle cx="7.500" cy="17.500" r="1.800"/><circle cx="17" cy="17.500" r="1.800"/>',
  instagram: '<rect x="4" y="4" width="16" height="16" rx="4.500"/><circle cx="12" cy="12" r="3.600"/><circle cx="16.700" cy="7.300" r=".600" fill="currentColor"/>',
  pinterest: '<circle cx="12" cy="12" r="8.500"/><path d="M10 20l1.800-8.500M9.300 13.500c-1.200-3 .500-5.500 3-5.500s3.700 2 3 4.500c-.600 2.300-3 3-4 1.500"/>',
  whatsapp: '<path d="M4 20l1.200-4.200A8 8 0 1 1 8.300 19L4 20Z"/><path d="M9 9.500c0 3 2.500 5.500 5.500 5.500l1-1.500-2-1-1 .800c-.800-.400-1.500-1.100-1.800-1.800l.800-1-1-2L9 9.500Z"/>',
};

export const icon = (name, cls = '') => raw(
  `<svg class="i ${cls}" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.600" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${PATHS[name]}</svg>`,
);

const petals = (n, attrs) => Array.from({ length: n }, (_, i) => `<ellipse ${attrs} transform="rotate(${(360 / n) * i} 24 24)"/>`).join('');

/** The brand mark: a five-petal crochet flower. */
export const flowerMark = raw(
  `<svg class="mark" viewBox="0 0 48 48" aria-hidden="true" focusable="false"><g fill="#F4D8D5" stroke="#75594A" stroke-width="1.800">${petals(5, 'cx="24" cy="12.500" rx="6" ry="8"')}</g><circle cx="24" cy="24" r="5.500" fill="#F6E7A9" stroke="#75594A" stroke-width="1.800"/><path d="M21.500 24a2.500 2.500 0 0 1 5 0" fill="none" stroke="#75594A" stroke-width="1.200" stroke-linecap="round"/></svg>`,
);

const doodle = (cls, viewBox, body) => raw(`<svg class="doodle ${cls}" viewBox="${viewBox}" aria-hidden="true" focusable="false" fill="none" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`);

export const art = {
  yarn: (cls = '') => doodle(cls, '0 0 120 110',
    '<circle cx="52" cy="54" r="40" fill="#F4D8D5" stroke="#75594A" stroke-width="2.500"/>'
    + '<g stroke="#75594A" stroke-width="2"><path d="M18 38c22 0 46 14 60 44M14 58c20-2 40 8 52 34M34 20c24 6 46 28 54 54M58 15c16 10 28 28 32 48"/>'
    + '<path d="M84 78c8 14 18 20 32 16" stroke-width="2.500"/></g>'),
  daisy: (cls = '') => doodle(cls, '0 0 48 48',
    `<g fill="#FFFDF8" stroke="#75594A" stroke-width="1.600">${petals(8, 'cx="24" cy="11" rx="4.500" ry="8"')}</g><circle cx="24" cy="24" r="6" fill="#F6E7A9" stroke="#75594A" stroke-width="1.600"/>`),
  bloom: (cls = '') => doodle(cls, '0 0 48 48',
    `<g fill="#F6E7A9" stroke="#75594A" stroke-width="1.600">${petals(6, 'cx="24" cy="12" rx="5.500" ry="8"')}</g><circle cx="24" cy="24" r="5.500" fill="#D96868" stroke="#75594A" stroke-width="1.600"/>`),
  loops: (cls = '') => doodle(cls, '0 0 160 30',
    '<path stroke="#B9C9A8" stroke-width="2.500" d="M4 20c6-18 20-18 20 0s14 18 20 0 20-18 20 0 14 18 20 0 20-18 20 0 14 18 20 0 20-18 20 0"/>'),
  leaf: (cls = '') => doodle(cls, '0 0 60 40',
    '<path fill="#B9C9A8" stroke="#75594A" stroke-width="1.800" d="M4 34C8 12 30 2 56 6 52 28 30 40 4 34Z"/><path stroke="#75594A" stroke-width="1.500" d="M6 33C22 26 38 16 54 7"/>'),
  heart: (cls = '') => doodle(cls, '0 0 40 36',
    '<path fill="#D96868" stroke="#75594A" stroke-width="1.800" d="M20 33S4 23 4 12a8 8 0 0 1 16-3 8 8 0 0 1 16 3c0 11-16 21-16 21Z"/>'),
  /** Big soft flower used inside "photo coming soon" tiles. */
  placeholder: raw(`<svg viewBox="0 0 48 48" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="1.100" stroke-dasharray="1.500 2" stroke-linecap="round">${petals(6, 'cx="24" cy="12" rx="6" ry="8.500"')}<circle cx="24" cy="24" r="5.500"/></g></svg>`),
};
