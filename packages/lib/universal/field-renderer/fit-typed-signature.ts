import Konva from 'konva';

/**
 * A name that does not fit its field even at this size is drawn at it and the field crops the rest,
 * which only a very long name in a very small field reaches.
 */
export const MIN_TYPED_SIGNATURE_FONT_SIZE = 4;

/**
 * Below this size a name takes more lines than its field was made for, so it stays readable: in a
 * one-line field a 29-character name would otherwise shrink to about 4.
 */
export const LEGIBLE_TYPED_SIGNATURE_FONT_SIZE = 8;

// The drawn letters fill at most this share of the field's width, and keep this much clear space
// above and below them. The signing page draws the field's 2 px border centred on its edge, so
// about 0.75 of the clear space is under the border.
const WIDTH_SHARE = 0.9;
const VERTICAL_CLEAR = 2.75;
const MAX_VERTICAL_CLEAR_SHARE = 0.125;

// Fewer lines win when their size is within this share of the best size, so a long name keeps the
// shape it has in a larger field instead of putting a first name on a line of its own.
const FEWER_LINES_SIZE_SHARE = 0.95;

// Noto Sans carries the mark of an accented capital up to about 0.94 of its size and tails down to
// about 0.23, so its lines need more room than Caveat's: at 1.3 a tail above an Á, É or Š keeps
// about 0.13 of the size clear.
const HANDWRITING_LINE_HEIGHT = 1;
const SANS_LINE_HEIGHT = 1.3;

// Letters are scanned once per line at this size and scaled, since a font's outlines scale evenly.
const INK_REFERENCE_SIZE = 64;
const INK_CACHE_LIMIT = 500;
const MAX_SCAN_WIDTH = 8192;

// Longer than any real name: such text skips the fit (it takes seconds on the server) and is drawn
// at the smallest size.
const MAX_FITTED_LENGTH = 256;

export const getTypedSignatureLineHeight = (fontFamily: string) =>
  fontFamily === 'Caveat' ? HANDWRITING_LINE_HEIGHT : SANS_LINE_HEIGHT;

/**
 * The first family of a CSS font list, the one that draws a Latin name. A check or load of the whole
 * Noto list would wait for and download the Chinese, Japanese and Korean files (about 30 MB), whose
 * @font-face rules have no unicode-range.
 */
export const getPrimaryFontFamily = (fontFamily: string) => fontFamily.split(',')[0].trim();

export type FitTypedSignatureOptions = {
  text: string;
  fontFamily: string;
  /** The field's own font size. The name never grows past it. */
  maxFontSize: number;
  /** In the same units as the font size. */
  width: number;
  height: number;
  minFontSize?: number;
  /** The distance of the lines in font sizes, when it is not the one a field uses. */
  lineHeight?: number;
  /** The clear space above and below the letters, when it is not the one a field keeps. */
  verticalClear?: number;
};

export type FittedTypedSignature = {
  fontSize: number;
  lineHeight: number;
  /** The name with its line breaks, to draw as is. */
  text: string;
  /**
   * The height for a text node that is centred on the field (align 'center', verticalAlign
   * 'middle'). It is taller than the field when the line boxes are, because Konva drops the lines
   * of a fixed-height node that do not fit it, even when the letters themselves do.
   */
  boxHeight: number;
  /**
   * Added to that node's position so the drawn letters rather than the font's line boxes sit in the
   * field's centre: handwriting fonts leave more room above their letters than below, and slant.
   */
  offsetX: number;
  offsetY: number;
};

type Piece = {
  text: string;
  /** True for the part after a dash inside a word, which joins the line without a space. */
  continuesWord: boolean;
};

type Layout = {
  fontSize: number;
  lines: string[];
};

type Ink = { left: number; right: number; ascent: number; descent: number };

// Lines break after a space or after a hyphen, never before a dash: Konva's own word wrap can break
// in front of a dash and start a line with it. So a part that starts with a dash (a dash typed
// between spaces, or onto the start of a word) is glued to the part before it, and no line can
// start with one. No lookbehind in the patterns: this runs on the signing page, and older Safari
// cannot parse one.
const STARTS_WITH_DASH = /^[-\u2010-\u2014]/;

const splitIntoPieces = (text: string): Piece[] => {
  const pieces: Piece[] = [];

  for (const word of text.trim().split(/\s+/)) {
    (word.match(/[^-]+-*|-+/g) ?? []).forEach((part, index) => {
      const previous = pieces[pieces.length - 1];

      if (previous && STARTS_WITH_DASH.test(part)) {
        previous.text = `${previous.text}${index > 0 ? '' : '\u00a0'}${part}`;
      } else {
        pieces.push({ text: part, continuesWord: index > 0 });
      }
    });
  }

  return pieces;
};

const measure = (text: string, fontSize: number, fontFamily: string) => {
  const node = new Konva.Text({ fontSize, fontFamily, letterSpacing: 0 });
  const size = node.measureSize(text);

  node.destroy();

  return size;
};

const breakIntoLines = (pieces: Piece[], fontSize: number, fontFamily: string, width: number): string[] | null => {
  const lines: string[] = [];
  let line = '';

  for (const piece of pieces) {
    if (measure(piece.text, fontSize, fontFamily).width > width) {
      return null;
    }

    const joined = line === '' ? piece.text : `${line}${piece.continuesWord ? '' : ' '}${piece.text}`;

    if (line !== '' && measure(joined, fontSize, fontFamily).width > width) {
      lines.push(line);
      line = piece.text;
    } else {
      line = joined;
    }
  }

  if (line !== '') {
    lines.push(line);
  }

  return lines;
};

// Where a line's letters reach, per unit of font size, from its start and its baseline. Found by
// drawing the line once and scanning the pixels, because skia-canvas, which draws the sealed PDF,
// reports the advance instead of the ink at the sides: metrics would size and centre a name
// differently on the signing page and in the PDF.
const scanInkPerEm = (line: string, fontFamily: string): Ink | null => {
  const size = INK_REFERENCE_SIZE;
  const advance = measure(line, size, fontFamily).width;
  if (advance + 2 * size > MAX_SCAN_WIDTH) {
    return null;
  }

  const canvas = Konva.Util.createCanvasElement();

  canvas.width = Math.ceil(advance + 2 * size);
  canvas.height = 3 * size;

  const context = canvas.getContext('2d');

  if (!context) {
    return null;
  }

  const node = new Konva.Text({ fontSize: size, fontFamily });

  context.font = node._getContextFont();
  context.textBaseline = 'alphabetic';
  context.fillStyle = '#000';
  context.fillText(line, size, 2 * size);
  node.destroy();

  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      if (data[(y * canvas.width + x) * 4 + 3] > 64) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
  }

  if (maxX < minX) {
    return null;
  }

  return {
    left: (minX - size) / size,
    right: (maxX + 1 - size) / size,
    ascent: (2 * size - minY) / size,
    descent: (maxY + 1 - 2 * size) / size,
  };
};

const inkCache = new Map<string, Ink | null>();

const inkOf = (line: string, fontSize: number, fontFamily: string): Ink => {
  const key = `${fontFamily}\n${line}`;
  let perEm = inkCache.get(key);

  if (perEm === undefined) {
    perEm = scanInkPerEm(line, fontFamily);

    // A browser that has not loaded the font yet draws a stand-in, which must not be remembered.
    const isFontReady =
      typeof document === 'undefined' ||
      document.fonts.check(`${INK_REFERENCE_SIZE}px ${getPrimaryFontFamily(fontFamily)}`, line);

    if (isFontReady) {
      if (inkCache.size >= INK_CACHE_LIMIT) {
        inkCache.clear();
      }

      inkCache.set(key, perEm);
    }
  }

  if (perEm) {
    return {
      left: perEm.left * fontSize,
      right: perEm.right * fontSize,
      ascent: perEm.ascent * fontSize,
      descent: perEm.descent * fontSize,
    };
  }

  const metrics = measure(line, fontSize, fontFamily);

  return { left: 0, right: metrics.width, ascent: metrics.actualBoundingBoxAscent, descent: metrics.actualBoundingBoxDescent };
};

/**
 * Where Konva draws the letters of these lines inside a node centred on the field (align 'center',
 * verticalAlign 'middle'): it centres each line's advance, and puts each baseline so the font's
 * ascent and descent are centred on the line box.
 */
const placeInk = (layout: Layout, fontFamily: string, width: number, height: number, lineHeight: number) => {
  const { fontSize, lines } = layout;
  const lineHeightPx = fontSize * lineHeight;
  const font = measure('M', fontSize, fontFamily);
  const firstBaseline =
    (height - lines.length * lineHeightPx) / 2 + lineHeightPx / 2 + (font.fontBoundingBoxAscent - font.fontBoundingBoxDescent) / 2;

  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;

  lines.forEach((line, index) => {
    const ink = inkOf(line, fontSize, fontFamily);
    const baseline = firstBaseline + index * lineHeightPx;
    const lineX = (width - measure(line, fontSize, fontFamily).width) / 2;

    top = Math.min(top, baseline - ink.ascent);
    bottom = Math.max(bottom, baseline + ink.descent);
    left = Math.min(left, lineX + ink.left);
    right = Math.max(right, lineX + ink.right);
  });

  return { top, bottom, left, right };
};

/**
 * The largest font size, up to the field's own size, at which a typed signature's drawn letters fit
 * inside its field with a margin, the name broken into the lines to draw at that size, and where to
 * put the text node so the letters sit in the field's centre.
 *
 * A name gets at most as many lines as the field holds at its own font size, so a one-line field
 * keeps a one-line signature. Only a name that would drop below a readable size that way gets more
 * lines, and a word is split only when it cannot fit whole even at the smallest size.
 *
 * MX: Documenso's v1 field insertion scaled typed signatures to their field; the Konva renderer that
 * replaced it lets a long name run out of the field and over the page.
 */
export const fitTypedSignature = (options: FitTypedSignatureOptions): FittedTypedSignature => {
  const { text, fontFamily, maxFontSize, width, height } = options;
  const lineHeight = options.lineHeight ?? getTypedSignatureLineHeight(fontFamily);
  const verticalClear = options.verticalClear ?? VERTICAL_CLEAR;
  const minFontSize = Math.min(options.minFontSize ?? MIN_TYPED_SIGNATURE_FONT_SIZE, maxFontSize);

  if (text.trim().length === 0 || width <= 0 || height <= 0) {
    return { fontSize: maxFontSize, lineHeight, text, boxHeight: height, offsetX: 0, offsetY: 0 };
  }

  if (text.length > MAX_FITTED_LENGTH) {
    return { fontSize: minFontSize, lineHeight, text, boxHeight: height, offsetX: 0, offsetY: 0 };
  }

  const pieces = splitIntoPieces(text);
  const widthLimit = width * WIDTH_SHARE;
  const heightLimit = height - 2 * Math.min(verticalClear, height * MAX_VERTICAL_CLEAR_SHARE);

  // Counted in font sizes, as Documenso's own overflow layout counts a field's lines, so the wider
  // line spacing of a sans name does not cost it a line.
  const linesAtFieldSize = Math.max(1, Math.floor(height / maxFontSize));

  const wholeWordsAt = (fontSize: number, maxLines: number): Layout | null => {
    const lines = breakIntoLines(pieces, fontSize, fontFamily, widthLimit);

    if (lines === null || lines.length > maxLines) {
      return null;
    }

    const ink = placeInk({ fontSize, lines }, fontFamily, width, height, lineHeight);

    return ink.right - ink.left <= widthLimit && ink.bottom - ink.top <= heightLimit ? { fontSize, lines } : null;
  };

  const largestFit = (layoutAt: (fontSize: number) => Layout | null): Layout | null => {
    const atMax = layoutAt(maxFontSize);

    if (atMax !== null) {
      return atMax;
    }

    let fits = layoutAt(minFontSize);

    if (fits === null) {
      return null;
    }

    let tooBig = maxFontSize;

    while (tooBig - fits.fontSize > 0.1) {
      const middle = (fits.fontSize + tooBig) / 2;
      const layout = layoutAt(middle);

      if (layout !== null) {
        fits = layout;
      } else {
        tooBig = middle;
      }
    }

    return fits;
  };

  const largestWithin = (maxLines: number) => largestFit((fontSize) => wholeWordsAt(fontSize, maxLines));

  const withinFieldLines = largestWithin(linesAtFieldSize);
  const isLegible = (withinFieldLines?.fontSize ?? 0) >= Math.min(LEGIBLE_TYPED_SIGNATURE_FONT_SIZE, maxFontSize);
  const best = isLegible ? withinFieldLines : (largestWithin(Number.POSITIVE_INFINITY) ?? withinFieldLines);

  if (best) {
    let chosen = best;

    // Only for a name that shrinks anyway: one that fits at the field's own size keeps that size.
    for (let maxLines = 1; best.fontSize < maxFontSize && maxLines < best.lines.length; maxLines++) {
      const fewer = largestWithin(maxLines);

      if (fewer && fewer.fontSize >= best.fontSize * FEWER_LINES_SIZE_SHARE) {
        chosen = fewer;
        break;
      }
    }

    const ink = placeInk(chosen, fontFamily, width, height, lineHeight);

    return {
      fontSize: chosen.fontSize,
      lineHeight,
      text: chosen.lines.join('\n'),
      // Konva adds the line heights one by one, and rounding can take the sum a hair past the product
      // and drop the last line; the node is centred, so the margin moves nothing.
      boxHeight: Math.max(height, chosen.lines.length * chosen.fontSize * lineHeight) + 1,
      offsetX: width / 2 - (ink.left + ink.right) / 2,
      offsetY: height / 2 - (ink.top + ink.bottom) / 2,
    };
  }

  // A word too long for the field even at the smallest size (a field under about 50 px wide): let
  // Konva split it where it must. The glued dashes keep their no-break space, but a split inside a
  // word can still land in front of a dash.
  const unbrokenText = pieces.map((piece, index) => `${index > 0 && !piece.continuesWord ? ' ' : ''}${piece.text}`).join('');

  const splitWords = largestFit((fontSize) => {
    const node = new Konva.Text({ text: unbrokenText, fontSize, fontFamily, lineHeight, letterSpacing: 0, width, wrap: 'word' });
    const fitsHeight = node.height() <= height;

    node.destroy();

    return fitsHeight ? { fontSize, lines: [unbrokenText] } : null;
  });

  return { fontSize: splitWords?.fontSize ?? minFontSize, lineHeight, text: unbrokenText, boxHeight: height, offsetX: 0, offsetY: 0 };
};
