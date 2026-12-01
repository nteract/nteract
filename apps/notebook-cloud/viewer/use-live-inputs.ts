import { useLayoutEffect, useRef } from "react";
import { BehaviorSubject } from "rxjs";

/**
 * A `BehaviorSubject` re-pushed on every render. Seeded synchronously so a
 * store's driver reads the current inputs the moment `activate` subscribes.
 */
export function useLiveInputs<T>(value: T): BehaviorSubject<T> {
  const subjectRef = useRef<BehaviorSubject<T> | null>(null);
  if (subjectRef.current === null) {
    subjectRef.current = new BehaviorSubject(value);
  }
  const subject = subjectRef.current;
  useLayoutEffect(() => {
    subject.next(value);
  });
  return subject;
}
