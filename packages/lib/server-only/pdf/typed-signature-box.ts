import { getSignatureFontFamily } from '../../constants/pdf';
import { fitTypedSignature } from '../../universal/field-renderer/fit-typed-signature';

export const TYPED_SIGNATURE_BOX_WIDTH = 100;

/** The box starts at the first height and grows only for a name that would be hard to read in it. */
export const TYPED_SIGNATURE_BOX_HEIGHTS = [40, 52, 64];

const MAX_FONT_SIZE = 16;

// The certificate sets names in this size, so a typed signature should not be smaller than that.
const READABLE_FONT_SIZE = 10;

// A taller box must earn its height: a single long word is as large in the lowest one.
const SIZE_SHARE_WORTH_GROWING_FOR = 0.95;

/**
 * Lays out a typed signature for its box on the signing certificate: whole words, broken only after
 * a space or a hyphen, as large as they fit up to the certificate's own size, and the lowest box in
 * which the name is readable.
 */
export const layoutTypedSignatureBox = (text: string) => {
  const fontFamily = getSignatureFontFamily(text);

  const layoutIn = (height: number) => ({
    height,
    fontFamily,
    ...fitTypedSignature({ text, fontFamily, maxFontSize: MAX_FONT_SIZE, width: TYPED_SIGNATURE_BOX_WIDTH, height }),
  });

  const lowest = layoutIn(TYPED_SIGNATURE_BOX_HEIGHTS[0]);

  if (lowest.fontSize >= READABLE_FONT_SIZE) {
    return lowest;
  }

  const layouts = [lowest, ...TYPED_SIGNATURE_BOX_HEIGHTS.slice(1).map(layoutIn)];
  const largest = Math.max(...layouts.map(({ fontSize }) => fontSize));
  const enough = Math.min(READABLE_FONT_SIZE, largest * SIZE_SHARE_WORTH_GROWING_FOR);

  return layouts.find(({ fontSize }) => fontSize >= enough) ?? lowest;
};
