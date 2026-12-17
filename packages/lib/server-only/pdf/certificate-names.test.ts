// sort-imports-ignore
import '../konva/skia-backend';

import { fileURLToPath } from 'node:url';

import { FontLibrary } from '@documenso/skia-canvas';
import Konva from 'konva';
import { beforeAll, describe, expect, it } from 'vitest';

import { breakTextForWidth } from './break-text';
import {
  createTypedSignatureNode,
  layoutTypedSignatureBox,
  TYPED_SIGNATURE_BOX_HEIGHTS,
  TYPED_SIGNATURE_BOX_WIDTH,
} from './typed-signature-box';

// The certificate measures the app's own font files; without them skia-canvas silently measures
// whatever font the machine has, and the line breaks below mean nothing.
beforeAll(() => {
  const font = (file: string) => fileURLToPath(new URL(`../../../../apps/remix/public/fonts/${file}`, import.meta.url));

  FontLibrary.use({
    Caveat: [font('caveat.ttf')],
    'Noto Sans': [font('noto-sans.ttf')],
    Inter: [font('inter-variablefont_opsz,wght.ttf')],
  });

  for (const family of ['Caveat', 'Noto Sans', 'Inter']) {
    expect(FontLibrary.has(family)).toBe(true);
  }
});

const LONG_NAME = 'Aleksandra Konstantinović-Radovanović Petrović';
const DOUBLE_SURNAME = 'Šćepan Đurđević-Stanković';

const NAMES = [
  'Ana Lee',
  'Dragoslav Obradović',
  DOUBLE_SURNAME,
  LONG_NAME,
  'Aleksandra Konstantinovic-Radovanovic Petrovic',
  'Kovács-Szentgyörgyi Erzsébet Boglárka',
];

const startsWithDash = (line: string) => /^\s*[-\u2010-\u2014]/.test(line);

/** Each line has to be a run of whole words of the name, a hyphen staying with the word before it. */
const expectWholeWords = (text: string, lines: string[]) => {
  const pieces = text.split(/(?<=-)|\s+/);
  const drawn = lines.flatMap((line) => line.split(/(?<=-)|\s+/));

  expect(drawn).toEqual(pieces);
};

describe('layoutTypedSignatureBox', () => {
  it.each(NAMES)('keeps the words of "%s" whole and inside the box', (name) => {
    const box = layoutTypedSignatureBox(name);
    const lines = box.text.split('\n');

    expectWholeWords(name, lines);
    expect(TYPED_SIGNATURE_BOX_HEIGHTS).toContain(box.height);

    for (const line of lines) {
      const width = new Konva.Text({ text: line, fontSize: box.fontSize, fontFamily: box.fontFamily }).width();

      expect(width).toBeLessThanOrEqual(TYPED_SIGNATURE_BOX_WIDTH);
    }

    expect(lines.length * box.fontSize).toBeLessThanOrEqual(box.height);
  });

  it('leaves a short name at its full size in the lowest box', () => {
    expect(layoutTypedSignatureBox('Ana Lee')).toMatchObject({ fontSize: 16, height: TYPED_SIGNATURE_BOX_HEIGHTS[0] });
  });

  it.each([DOUBLE_SURNAME, LONG_NAME])('grows the box until "%s" stands out from the name beside it', (name) => {
    const box = layoutTypedSignatureBox(name);

    expect(box.height).toBeGreaterThan(TYPED_SIGNATURE_BOX_HEIGHTS[0]);
    expect(box.fontSize).toBeGreaterThanOrEqual(12);
  });

  it('does not grow the box for one long word, which a taller box would not make larger', () => {
    expect(layoutTypedSignatureBox('Konstantinopolitanović').height).toBe(TYPED_SIGNATURE_BOX_HEIGHTS[0]);
  });
});

describe('createTypedSignatureNode', () => {
  const drawnLines = (node: Konva.Text) =>
    (node as unknown as { textArr: { text: string }[] }).textArr.map((line) => line.text);

  it.each(NAMES)('draws every line of "%s"', (name) => {
    expect(drawnLines(createTypedSignatureNode(name).node)).toEqual(layoutTypedSignatureBox(name).text.split('\n'));
  });

  it('cuts a text of hundreds of letters off at the box', () => {
    const text = 'Đorđević '.repeat(80);
    const { node, height } = createTypedSignatureNode(text);

    expect(drawnLines(node).join(' ').length).toBeLessThan(text.trim().length);
    expect(node.y()).toBeGreaterThanOrEqual(0);
    expect(node.y() + node.height()).toBeLessThanOrEqual(height);
  });
});

describe('breakTextForWidth', () => {
  // The name column on an A4 page: 30 % of the page without its margins and row padding, less the gap.
  const A4_COLUMN = (595 - 2 * 48 - 2 * 12) * 0.3 - 10;
  const HALF_LETTER_COLUMN = (396 - 2 * 48 - 2 * 12) * 0.3 - 10;

  const breakName = (text: string, width = A4_COLUMN) =>
    breakTextForWidth({ width, fontSize: 10, text, fontStyle: '500' }).split('\n');
  const breakEmail = (text: string) => breakTextForWidth({ width: A4_COLUMN, fontSize: 10, text }).split('\n');

  it.each(NAMES)('keeps the words of "%s" whole, no line starting with a dash', (name) => {
    const lines = breakName(name);

    expectWholeWords(name, lines);
    expect(lines.some(startsWithDash)).toBe(false);
  });

  it('breaks a double surname that is wider than the column after its hyphen', () => {
    expect(breakName(LONG_NAME)).toEqual(['Aleksandra', 'Konstantinović-', 'Radovanović Petrović']);
  });

  it('breaks a double surname typed with a longer dash the same way', () => {
    expect(breakName(LONG_NAME.replace('-', '\u2013'))).toEqual([
      'Aleksandra',
      'Konstantinović\u2013',
      'Radovanović Petrović',
    ]);
  });

  it('keeps a dash typed between spaces with the word before it', () => {
    const lines = breakName('Aleksandra Konstantinović - Radovanović');

    expect(lines.some(startsWithDash)).toBe(false);
    expect(lines.join(' ')).toBe('Aleksandra Konstantinović - Radovanović');
  });

  it.each(NAMES)('keeps every word of "%s" whole on a half-letter page, whose column is half as wide', (name) => {
    const words = breakName(name, HALF_LETTER_COLUMN).flatMap((line) => line.split(/[\s-]+/).filter(Boolean));

    expect(words).toEqual(name.split(/[\s-]+/));
  });

  it.each([...NAMES, 'Aleksandra Konstantinović - Radovanović', '-'.repeat(60)])(
    'loses nothing of "%s" in a column too narrow for its words',
    (name) => {
      for (const width of [60, 40, 25]) {
        const lines = breakName(name, width);

        expect(lines.every((line) => line.trim() !== '')).toBe(true);
        expect(lines.join('').replace(/\s+/g, '')).toBe(name.replace(/\s+/g, ''));
        expect(lines.length).toBeLessThanOrEqual(name.length);
      }
    },
  );

  it('keeps a hyphenated domain on one line when it fits', () => {
    expect(breakEmail('aleksandra.petrovic@partner-one.example')).toEqual([
      'aleksandra.petrovic@',
      'partner-one.example',
    ]);
  });

  it('breaks a domain that is wider than the column after a hyphen', () => {
    const lines = breakEmail('ana@international-advertising-and-communication-holding.example');

    expect(lines.length).toBeGreaterThan(2);
    expect(lines.slice(1, -1).every((line) => line.endsWith('-'))).toBe(true);
    expect(lines.join('')).toBe('ana@international-advertising-and-communication-holding.example');
  });

  it('cuts a word without a hyphen only when it cannot fit', () => {
    const word = 'Donaudampfschifffahrtselektrizitaetenhauptbetriebswerk';
    const lines = breakName(word);

    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join('')).toBe(word);
  });
});
