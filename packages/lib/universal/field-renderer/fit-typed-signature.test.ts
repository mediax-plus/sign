// sort-imports-ignore
import '../../server-only/konva/skia-backend';

import { fileURLToPath } from 'node:url';

import { FontLibrary } from '@documenso/skia-canvas';
import Konva from 'konva';
import { beforeAll, describe, expect, it } from 'vitest';

import { getSignatureFontFamily } from '../../constants/pdf';
import { MIN_TYPED_SIGNATURE_FONT_SIZE, fitTypedSignature } from './fit-typed-signature';

// The sealed PDF measures the app's own Caveat file; without it skia-canvas silently measures
// whatever sans font the machine has, and the sizes below mean nothing.
beforeAll(() => {
  const font = (file: string) => fileURLToPath(new URL(`../../../../apps/remix/public/fonts/${file}`, import.meta.url));

  FontLibrary.use({ Caveat: [font('caveat.ttf')], 'Noto Sans': [font('noto-sans.ttf')] });

  expect(FontLibrary.has('Caveat')).toBe(true);
  expect(FontLibrary.has('Noto Sans')).toBe(true);
});

// 200 x 60 and 90 x 30 px fields on an A4 page drawn 800 px wide, in the renderer's PDF point units.
const TWO_LINE_FIELD = { width: 148.75, height: 44.6 };
const ONE_LINE_FIELD = { width: 66.9, height: 22.3 };
const FIELD_FONT_SIZE = 18;

const widthOf = (text: string, fontSize: number, fontFamily: string) =>
  new Konva.Text({ text, fontSize, fontFamily }).width();

const fit = (text: string, field: { width: number; height: number }, maxFontSize = FIELD_FONT_SIZE) =>
  fitTypedSignature({
    text,
    fontFamily: getSignatureFontFamily(text),
    maxFontSize,
    width: field.width,
    height: field.height,
  });

const expectInsideField = (text: string, field: { width: number; height: number }) => {
  const fitted = fit(text, field);
  const lines = fitted.text.split('\n');

  expect(lines.length * fitted.fontSize).toBeLessThanOrEqual(field.height);

  for (const line of lines) {
    expect(widthOf(line, fitted.fontSize, getSignatureFontFamily(text))).toBeLessThanOrEqual(field.width);
    expect(line.startsWith('-')).toBe(false);
  }

  expect(fitted.text.replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));

  return { fitted, lines };
};

describe('fitTypedSignature', () => {
  it('keeps the field size and the name as typed when the name fits', () => {
    expect(fit('Ana Lee', TWO_LINE_FIELD)).toMatchObject({ fontSize: FIELD_FONT_SIZE, text: 'Ana Lee' });
  });

  it('keeps the field size for a name that fits on two lines, rather than one smaller line', () => {
    expect(fit('Aleksandra Stojanovic', TWO_LINE_FIELD).fontSize).toBe(FIELD_FONT_SIZE);
  });

  it('never starts a line with a dash typed between spaces', () => {
    const { lines } = expectInsideField('Aleksandra Konstantinovic - Radovanovic', TWO_LINE_FIELD);

    expect(lines.length).toBeGreaterThan(1);
  });

  it('never starts a line with a dash, however it is typed', () => {
    const cases = [
      { name: 'Aleksandra Petrovic -- Jovanovic', field: { width: 71.5, height: 22.3 } },
      { name: 'Mary Smith -Jones', field: { width: 30, height: 22.3 } },
      { name: 'Marija Petrović –Jovanović', field: { width: 45, height: 22.3 } },
    ];

    for (const { name, field } of cases) {
      const lines = fit(name, field).text.split('\n');

      expect(lines.slice(1).filter((line) => /^[-‐-—]/.test(line))).toEqual([]);
    }
  });

  it('keeps the field size when a dash only needs the word before it on the next line', () => {
    expect(fit('Aleksandra Petrovic -- Jovanovic', TWO_LINE_FIELD).fontSize).toBe(FIELD_FONT_SIZE);
    expect(fit('Marija Petrović –Jovanović', { width: 178, height: 60 }).fontSize).toBe(FIELD_FONT_SIZE);
  });

  it('draws every line of a three-line accented name', () => {
    // Konva adds the line heights one by one; at some sizes the sum runs a hair past the product.
    const field = { width: 113, height: 66.1 };
    const name = 'Jovana Đurđević Šćepanović';
    const fitted = fit(name, field);
    const drawn = new Konva.Text({
      text: fitted.text,
      fontSize: fitted.fontSize,
      lineHeight: fitted.lineHeight,
      fontFamily: getSignatureFontFamily(name),
      width: field.width,
      height: fitted.boxHeight,
      wrap: 'word',
    });
    const drawnLines = (drawn as unknown as { textArr: { text: string }[] }).textArr.length;

    expect(fitted.text.split('\n')).toHaveLength(3);
    expect(drawnLines).toBe(3);
  });

  it('shrinks a long name to the largest size that keeps it whole inside the field', () => {
    const name = 'Aleksandra Konstantinovic-Radovanovic Petrovic Jovanovic-Stojanovic';
    const { fitted, lines } = expectInsideField(name, TWO_LINE_FIELD);

    expect(fitted.fontSize).toBeLessThan(FIELD_FONT_SIZE);
    expect(lines.length).toBeLessThanOrEqual(2);

    // Two lines of 18 fit the height, so the width is what stops a larger size: a line nearly fills
    // the 90% of the field a shrunk name may use.
    const widestLine = Math.max(...lines.map((line) => widthOf(line, fitted.fontSize, getSignatureFontFamily(name))));

    expect(widestLine).toBeGreaterThan(0.85 * TWO_LINE_FIELD.width);
  });

  it('keeps a one-line field to one line while the name stays readable', () => {
    const { fitted, lines } = expectInsideField('Ana Petrovic', ONE_LINE_FIELD);

    expect(fitted.fontSize).toBeLessThan(FIELD_FONT_SIZE);
    expect(lines).toHaveLength(1);
  });

  it('gives a long name more lines in a one-line field rather than an unreadable size', () => {
    const { lines } = expectInsideField('Aleksandra Konstantinovic-Radovanovic Petrovic', ONE_LINE_FIELD);

    expect(lines.length).toBeGreaterThan(1);
  });

  it('keeps every line of an accented name, whose lines are spaced wider', () => {
    // A 204 x 57 px field, drawn as the renderer draws it. Konva drops the lines of a text node that
    // do not fit its height, so a node only as tall as the field could lose the second line.
    const field = { width: 151.7, height: 42.4 };
    const name = 'Vladimir Aranđelović';
    const fitted = fit(name, field);
    const drawn = new Konva.Text({
      text: fitted.text,
      fontSize: fitted.fontSize,
      lineHeight: fitted.lineHeight,
      fontFamily: getSignatureFontFamily(name),
      width: field.width,
      height: fitted.boxHeight,
      wrap: 'word',
    });
    const drawnText = (drawn as unknown as { textArr: { text: string }[] }).textArr.map((line) => line.text).join(' ');

    expect(fitted.lineHeight).toBeGreaterThan(1);
    expect(drawnText).toBe(name);
  });

  it('splits a word only when it cannot fit whole even at the smallest size', () => {
    const name = `Ana ${'Konstantinovicradovanovic'.repeat(6)}`;
    const field = { width: 60, height: 44.6 };
    const fontFamily = getSignatureFontFamily(name);

    expect(widthOf(name.split(' ')[1], MIN_TYPED_SIGNATURE_FONT_SIZE, fontFamily)).toBeGreaterThan(field.width);

    const fitted = fit(name, field);
    const drawn = new Konva.Text({ text: fitted.text, fontSize: fitted.fontSize, fontFamily, width: field.width, wrap: 'word' });

    expect(fitted.fontSize).toBeGreaterThanOrEqual(MIN_TYPED_SIGNATURE_FONT_SIZE);
    expect(drawn.height()).toBeLessThanOrEqual(field.height);
  });
});
