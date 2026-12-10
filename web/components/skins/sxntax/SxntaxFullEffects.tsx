'use client';

import { useCallback, useEffect, useRef } from 'react';
import { Kawarp } from '@kawarp/react';
import styles from './Sxntax.module.css';
import NewpixieCrtOverlay, { type CrtTransitionProfile } from './NewpixieCrtOverlay';

export default function SxntaxFullEffects({
  coverSrc,
  animationSpeed,
  transitionDuration,
  transitionIntensityRef,
  transitionProfile,
  onReady,
}: {
  coverSrc: string | null;
  animationSpeed: number;
  transitionDuration: number;
  transitionIntensityRef: { current: number };
  transitionProfile: CrtTransitionProfile;
  onReady: () => void;
}) {
  const readyRef = useRef(false);
  const crtReadyRef = useRef(false);
  const settleReadyRef = useRef(false);
  const tryReady = useCallback(() => {
    if (readyRef.current || !crtReadyRef.current || !settleReadyRef.current) return;
    readyRef.current = true;
    onReady();
  }, [onReady]);

  const handleFirstFrame = useCallback(() => {
    crtReadyRef.current = true;
    tryReady();
  }, [tryReady]);

  // Give the lazy chunk/Kawarp surface a few compositor frames to exist before
  // dissolving the gate. A bounded fallback still prevents WebGL failure from
  // trapping the listener.
  useEffect(() => {
    const settle = window.setTimeout(() => {
      settleReadyRef.current = true;
      tryReady();
    }, 420);
    const fallback = window.setTimeout(() => {
      if (readyRef.current) return;
      readyRef.current = true;
      onReady();
    }, 1400);
    return () => {
      window.clearTimeout(settle);
      window.clearTimeout(fallback);
    };
  }, [onReady, tryReady]);

  return (
    <>
      {coverSrc && (
        <div className={styles.kawarp} aria-hidden="true">
          <Kawarp
            src={coverSrc}
            dithering={0}
            animationSpeed={animationSpeed}
            transitionDuration={transitionDuration}
            className={styles.kawarpCanvas}
          />
        </div>
      )}
      <NewpixieCrtOverlay
        className={styles.crt}
        transitionIntensityRef={transitionIntensityRef}
        transitionProfile={transitionProfile}
        onFirstFrame={handleFirstFrame}
      />
    </>
  );
}
