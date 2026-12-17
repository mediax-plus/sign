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
const LONG_HANDWRITTEN_NAME = 'Aleksandra Konstantinovic-Radovanovic Petrovic';
const DOUBLE_SURNAME = 'Šćepan Đurđević-Stanković';

const NAMES = [
  'Ana Lee',
  'Dragoslav Obradović',
  DOUBLE_SURNAME,
  LONG_NAME,
  LONG_HANDWRITTEN_NAME,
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

  it.each([
    { name: DOUBLE_SURNAME, size: 11.5 },
    { name: LONG_NAME, size: 11.5 },
    { name: LONG_HANDWRITTEN_NAME, size: 14 },
  ])('grows the box until "$name" is drawn at $size or larger', ({ name, size }) => {
    const box = layoutTypedSignatureBox(name);

    expect(box.height).toBeGreaterThan(TYPED_SIGNATURE_BOX_HEIGHTS[0]);
    expect(box.fontSize).toBeGreaterThanOrEqual(size);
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

  it.each(NAMES)('keeps the letters of "%s" 5 clear of the frame above and below', (name) => {
    const scale = 4;
    const { node, height } = createTypedSignatureNode(name);
    const canvas = node.toCanvas({ x: 0, y: 0, width: TYPED_SIGNATURE_BOX_WIDTH, height, pixelRatio: scale });
    const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data ?? [];
    const inkedRows: number[] = [];

    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        if (pixels[(y * canvas.width + x) * 4 + 3] > 64) {
          inkedRows.push(y);
          break;
        }
      }
    }

    // The fit scans the letters at 64 px and this picture has 4 px per unit, so a quarter unit is noise.
    expect(inkedRows[0] / scale).toBeGreaterThan(4.7);
    expect(height - (inkedRows[inkedRows.length - 1] + 1) / scale).toBeGreaterThan(4.7);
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

  it('breaks the name in an address that is wider than the column after a dot or a hyphen', () => {
    expect(breakEmail('aleksandra.konstantinovic-radovanovic@partner-one.example')).toEqual([
      'aleksandra.konstantinovic-',
      'radovanovic@',
      'partner-one.example',
    ]);
    expect(breakEmail('aleksandra_petrovic.konstantinovic@partner-one.example')).toEqual([
      'aleksandra_petrovic.',
      'konstantinovic@',
      'partner-one.example',
    ]);
  });

  it('breaks an address before the "@" when only that does not fit', () => {
    expect(breakEmail('aleksandra.konstantinovich@partner-one.example')).toEqual([
      'aleksandra.konstantinovich',
      '@partner-one.example',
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
