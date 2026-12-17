import Konva from 'konva';

type BreakTextForWidthOptions = {
  text: string;
  width: number;
  fontSize: number;
  fontStyle?: string;
};

// The dashes a line may end with but not start with. U+2011, which forbids a break, is not one.
const DASHES = '-\u2010\u2012\u2013\u2014';

// Where a word wider than the column may be broken: the dots and underscores are those of addresses and
// file names.
const BREAK_AFTER = `${DASHES}._`;

const startsWithDash = (text: string) => {
  const [first] = text.trimStart();

  return first !== undefined && DASHES.includes(first);
};

/**
 * Konva wraps either at any character or at spaces and dashes, which splits names mid-word and
 * emails at random points. This inserts line breaks after spaces and "@" only, so names wrap
 * between words and an email address breaks only after its "@" ("partner.name@" then
 * "example.com", never "example." then "com"). Only a part that is still wider than the column on a line
 * of its own is broken further: before its "@" when that is all that does not fit, or after its last
 * dash, dot or underscore that fits, so a double surname breaks between its halves, or else at the last
 * character that fits. A dash therefore starts a line only where the word before it fills the whole
 * column. Call after the fonts are registered so the widths are measured in Inter.
 */
export const breakTextForWidth = ({ text, width, fontSize, fontStyle }: BreakTextForWidthOptions) => {
  const measure = (value: string) =>
    new Konva.Text({
      text: value,
      fontFamily: 'Inter',
      fontSize,
      fontStyle,
    }).width();

  const parts: string[] = [];

  for (const part of text.match(/[^\s@]+[\s@]*|[\s@]+/g) ?? [text]) {
    // A dash typed between spaces stays with the word before it.
    if (parts.length > 0 && startsWithDash(part)) {
      parts[parts.length - 1] += part;
    } else {
      parts.push(part);
    }
  }

  const lines: string[] = [];
  let line = '';

  for (const part of parts) {
    const candidate = line + part;

    if (line && measure(candidate.trimEnd()) > width) {
      lines.push(line.trimEnd());
      line = part;
    } else {
      line = candidate;
    }

    // Fallback for a part that does not fit even on a line of its own.
    while (line.trimEnd().length > 1 && measure(line.trimEnd()) > width) {
      let cut = line.trimEnd().length - 1;

      while (cut > 1 && measure(line.slice(0, cut)) > width) {
        cut--;
      }

      const lastBreak = Math.max(...[...BREAK_AFTER].map((mark) => line.lastIndexOf(mark, cut - 1)));

      if (lastBreak > 0 && line[cut] !== '@') {
        cut = lastBreak + 1;
      }

      lines.push(line.slice(0, cut).trimEnd());
      line = line.slice(cut).trimStart();
    }
  }

  lines.push(line.trimEnd());

  return lines.join('\n');
};
