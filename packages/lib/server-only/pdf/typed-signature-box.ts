import Konva from 'konva';

import { getSignatureFontFamily } from '../../constants/pdf';
import { fitTypedSignature } from '../../universal/field-renderer/fit-typed-signature';

export const TYPED_SIGNATURE_BOX_WIDTH = 100;

/** The box starts at the first height and grows only for a name that would be small in it. */
export const TYPED_SIGNATURE_BOX_HEIGHTS = [40, 52, 64];

const MAX_FONT_SIZE = 16;

// The clear space the fit leaves at the sides of this box, a twentieth of its width, kept above and below too.
const VERTICAL_CLEAR = 5;

// A name smaller than this gets a taller box: the certificate sets names at 10, and a signature should
// stand out from the name beside it. Caveat draws its small letters a third lower than Noto Sans.
const WANTED_HANDWRITING_FONT_SIZE = 14;
const WANTED_SANS_FONT_SIZE = 11.5;

// Closer than in a field, so the lines of a name hold together inside the frame. An accented capital
// reaches 0.94 of the size above its line and a tail 0.24 below it, so they stay apart.
const SANS_LINE_HEIGHT = 1.25;

// A taller box must earn its height: a single long word is as large in the lowest one.
const SIZE_SHARE_WORTH_GROWING_FOR = 0.95;

/**
 * Lays out a typed signature for its box on the signing certificate: whole words, broken only after
 * a space or a hyphen, as large as they fit up to the certificate's own size, and the lowest box in
 * which the name gets the wanted size.
 */
export const layoutTypedSignatureBox = (text: string) => {
  const fontFamily = getSignatureFontFamily(text);
  const isHandwriting = fontFamily === 'Caveat';
  const wantedFontSize = isHandwriting ? WANTED_HANDWRITING_FONT_SIZE : WANTED_SANS_FONT_SIZE;

  const layoutIn = (height: number) => ({
    height,
    fontFamily,
    ...fitTypedSignature({
      text,
      fontFamily,
      maxFontSize: MAX_FONT_SIZE,
      width: TYPED_SIGNATURE_BOX_WIDTH,
      height,
      lineHeight: isHandwriting ? undefined : SANS_LINE_HEIGHT,
      verticalClear: VERTICAL_CLEAR,
    }),
  });

  const lowest = layoutIn(TYPED_SIGNATURE_BOX_HEIGHTS[0]);

  if (lowest.fontSize >= wantedFontSize) {
    return lowest;
  }

  const layouts = [lowest, ...TYPED_SIGNATURE_BOX_HEIGHTS.slice(1).map(layoutIn)];
  const largest = Math.max(...layouts.map(({ fontSize }) => fontSize));
  const enough = Math.min(wantedFontSize, largest * SIZE_SHARE_WORTH_GROWING_FOR);

  return layouts.find(({ fontSize }) => fontSize >= enough) ?? lowest;
};

/** The typed signature as a text node centred in its box, whose corner is at 0,0, and the height of that box. */
export const createTypedSignatureNode = (text: string) => {
  const { height, boxHeight, offsetX, offsetY, ...font } = layoutTypedSignatureBox(text);

  const node = new Konva.Text({ ...font, x: offsetX, align: 'center', width: TYPED_SIGNATURE_BOX_WIDTH });

  // Konva drops the lines that do not fit a fixed height, and the line boxes of a fitted name can be
  // taller than the box itself. So only a text of hundreds of letters gets a fixed height.
  if (node.height() > boxHeight) {
    node.height(boxHeight);
  }

  node.y((height - node.height()) / 2 + offsetY);

  return { node, height };
};
