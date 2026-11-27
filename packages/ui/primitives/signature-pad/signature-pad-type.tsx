import { useLingui } from '@lingui/react/macro';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { cn } from '../../lib/utils';

export type SignaturePadTypeProps = {
  className?: string;
  value?: string;
  defaultValue?: string;
  onChange: (_value: string) => void;
};

export const SignaturePadType = ({ className, value, defaultValue, onChange }: SignaturePadTypeProps) => {
  const { t } = useLingui();

  const $isDirty = useRef(false);
  // Colors don't actually work for text.

  const $input = useRef<HTMLInputElement>(null);

  // MX: a long name shrinks so the whole of it stays visible in the box instead of scrolling out.
  const [fittedFontSize, setFittedFontSize] = useState<number | null>(null);

  const fitFontSize = useCallback((text: string) => {
    const input = $input.current;

    if (!input || !text) {
      setFittedFontSize(null);
      return;
    }

    const style = window.getComputedStyle(input);
    const availableWidth = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const textWidth = measureTextWidth(text, `${style.fontWeight} ${TYPED_NAME_FONT_SIZE}px ${style.fontFamily}`);

    if (availableWidth <= 0 || textWidth <= availableWidth) {
      setFittedFontSize(null);
      return;
    }

    setFittedFontSize(Math.max(MIN_TYPED_NAME_FONT_SIZE, Math.floor((TYPED_NAME_FONT_SIZE * availableWidth) / textWidth)));
  }, []);

  useEffect(() => {
    if (!$isDirty.current && !value && defaultValue) {
      $isDirty.current = true;
      onChange(defaultValue);
    }
  }, [defaultValue, value, onChange]);

  useLayoutEffect(() => {
    fitFontSize(value ?? '');
  }, [value, fitFontSize]);

  useEffect(() => {
    const input = $input.current;

    if (!input) {
      return;
    }

    const refit = () => fitFontSize(input.value);

    const observer = new ResizeObserver(refit);
    observer.observe(input);

    // Measured with a fallback font until the signature font has loaded.
    void document.fonts.ready.then(refit);

    return () => observer.disconnect();
  }, [fitFontSize]);

  return (
    <div className={cn('flex h-full w-full items-center justify-center', className)}>
      <input
        ref={$input}
        data-testid="signature-pad-type-input"
        placeholder={t`Type your signature`}
        className="w-full bg-transparent px-4 text-center font-signature text-7xl text-foreground placeholder:text-4xl focus-visible:outline-none focus-visible:ring-0 focus-visible:ring-offset-0"
        // style={{ color: selectedColor }}
        style={fittedFontSize ? { fontSize: `${fittedFontSize}px` } : undefined}
        value={value}
        onChange={(event) => {
          onChange(event.target.value.trimStart());
          $isDirty.current = true;
        }}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
      />

      {/* <SignaturePadColorPicker selectedColor={selectedColor} setSelectedColor={setSelectedColor} /> */}
    </div>
  );
};

// Tailwind's text-7xl, the box's own size.
const TYPED_NAME_FONT_SIZE = 72;
const MIN_TYPED_NAME_FONT_SIZE = 12;

let measureContext: CanvasRenderingContext2D | null = null;

const measureTextWidth = (text: string, font: string) => {
  if (!measureContext) {
    measureContext = document.createElement('canvas').getContext('2d');
  }

  if (!measureContext) {
    return 0;
  }

  measureContext.font = font;

  return measureContext.measureText(text).width;
};
