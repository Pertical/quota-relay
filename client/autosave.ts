import { useEffect, useRef, useState } from "react";

/** The parts of Paseo's settings hook that saving needs. */
export interface SavableSettings<Values extends object> {
  status: string;
  values?: Values;
  revision?: string;
  saving: boolean;
  save(values: Values, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}

/**
 * Saves each change as it is made, one write at a time. Changes made during a write are kept and
 * written next, on top of whatever is saved by then, so quick edits cannot undo each other.
 * `pending` holds what is not saved yet; showing it over the saved values keeps the screen current.
 */
export function useAutosave<Values extends object>(
  settings: SavableSettings<Values>,
  onResult: (ok: boolean, changed: Partial<Values>) => void,
) {
  const [pending, setPending] = useState<Partial<Values>>({});
  const [attempt, setAttempt] = useState(0);
  const writing = useRef(false);
  const retried = useRef(false);
  const latest = useRef({ settings, pending, onResult });
  latest.current = { settings, pending, onResult };

  useEffect(() => {
    if (settings.status !== "ready" || !settings.values || settings.revision === undefined) return;
    if (settings.saving || writing.current || Object.keys(pending).length === 0) return;
    writing.current = true;
    const sent = pending;
    void settings
      .save({ ...settings.values, ...sent }, settings.revision)
      .catch(() => false)
      .then(async (ok) => {
        // Another device may have saved first. The change is only the edited fields, so it is safe to
        // put on top of the newer settings once.
        const retry = !ok && !retried.current;
        if (!ok) await latest.current.settings.reload().catch(() => undefined);
        writing.current = false;
        retried.current = retry;
        if (retry) {
          setAttempt((count) => count + 1);
          return;
        }
        setPending((current) => {
          const left = { ...current };
          for (const key of Object.keys(sent) as Array<keyof Values>) if (left[key] === sent[key]) delete left[key];
          return left;
        });
        latest.current.onResult(ok, sent);
      });
  }, [pending, attempt, settings.status, settings.revision, settings.saving]);

  return {
    pending,
    change: (patch: Partial<Values>) => setPending((current) => ({ ...current, ...patch })),
    /** Writes a last change while the screen closes, when no further render will come. */
    flush: (patch: Partial<Values>) => {
      const { settings: now, pending: waiting } = latest.current;
      if (now.status !== "ready" || !now.values || now.revision === undefined) return;
      void now.save({ ...now.values, ...waiting, ...patch }, now.revision).catch(() => false);
    },
  };
}
