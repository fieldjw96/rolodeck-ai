"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

import {
  SECTOR_LABELS,
  SECTOR_VALUES,
  STAGE_LABELS,
  STATED_STAGE_VALUES,
} from "../../db/profile-input";
import { HOME_PATH } from "../../lib/auth/paths";
import { BAY_AREA, type Area } from "../../lib/location/bay-area";
import styles from "./onboarding.module.css";

type UserProfileBody = {
  sectors: string[];
  stages: string[];
  area: Area | null;
  excluded_sectors: string[];
};

type SaveState =
  { status: "idle" } | { status: "saving" } | { status: "rejected" };

/** Shown when saving or skipping fails, so a User is not left staring at a form that quietly
 * did nothing. */
export const SAVE_ERROR_MESSAGE =
  "Couldn't save your preferences. Check your connection and try again.";

/**
 * The Area radios, in the order they are shown — the same two choices, the same wording, as
 * Settings' own `AREA_CHOICES` in `app/(app)/settings/settings.tsx`. Kept as a second literal
 * here rather than imported, since the two screens' styling and markup differ enough that
 * sharing the array bought little, and Settings is out of scope for this Ticket.
 */
const AREA_CHOICES: {
  id: string;
  value: Area | null;
  label: string;
  description: string;
}[] = [
  {
    id: "area-bay-area",
    value: BAY_AREA,
    label: BAY_AREA,
    description:
      "Bay Area companies rank higher in your Deck. The Diary shows Bay Area Events.",
  },
  {
    id: "area-not-set",
    value: null,
    label: "Not set",
    description:
      "Your Deck is not ordered by place. The Diary still shows Bay Area Events.",
  },
];

async function putUserProfile(body: UserProfileBody): Promise<boolean> {
  const response = await fetch("/api/user-profile", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  return response.ok;
}

/** Toggles `value` in `set`, returning a new Set so React sees a change. */
function toggled(set: Set<string>, value: string): Set<string> {
  const next = new Set(set);

  if (next.has(value)) {
    next.delete(value);
  } else {
    next.add(value);
  }

  return next;
}

/**
 * Asks a brand new User for Sectors and Stages, once, before their first Deck.
 *
 * Both groups default to everything selected rather than nothing: a User who has not thought
 * about it yet should start from "surprise me with anything" — which is what an unsaved User
 * Profile already ranks like — rather than from a form that reads like a restriction before
 * they have touched it. Skip takes the same claim all the way and saves an empty User Profile
 * instead, which ranks the Deck exactly as if this screen had never run.
 *
 * Per docs/adr/0011, picking Sectors and Stages here *reorders* the Deck; it does not hide
 * anything. Excluding a Sector is a different, stronger claim — "never show me this" — and
 * stays in Settings, where it can wait until a User has actually seen enough to mean it. Saying
 * both of those plainly, in words rather than only in a checkbox's position, is what the
 * Ticket's Acceptance Criteria ask this screen to get right.
 *
 * Area defaults to the Bay Area rather than to stating nothing, unlike Sectors and Stages
 * defaulting to "everything" rather than nothing: a new User who has not thought about place
 * should start on this product's own brief, Bay Area startups, rather than on whatever the
 * newest ingested row happens to be — see Ticket #423. A User who chooses Not set here gets
 * exactly what Settings' own Not set gets: an unordered-by-place Deck, per docs/adr/0011.
 */
export function Onboarding() {
  const router = useRouter();
  const [sectors, setSectors] = useState<Set<string>>(
    () => new Set(SECTOR_VALUES),
  );
  const [stages, setStages] = useState<Set<string>>(
    () => new Set(STATED_STAGE_VALUES),
  );
  const [area, setArea] = useState<Area | null>(BAY_AREA);
  const [save, setSave] = useState<SaveState>({ status: "idle" });

  async function submit(body: UserProfileBody) {
    setSave({ status: "saving" });

    const ok = await putUserProfile(body).catch(() => false);

    if (ok) {
      router.push(HOME_PATH);
      return;
    }

    setSave({ status: "rejected" });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    void submit({
      sectors: [...sectors],
      stages: [...stages],
      area,
      excluded_sectors: [],
    });
  }

  function handleSkip() {
    // One click, regardless of whatever is checked: skipping is a separate claim from
    // unchecking everything by hand, and it leaves no room to get that claim half right. Area
    // is the one exception: it is not a checkbox a User forgot to uncheck, it is a radio that
    // already reads either the default or a choice the User just made, so Skip carries it
    // through rather than overwriting it.
    void submit({ sectors: [], stages: [], area, excluded_sectors: [] });
  }

  const saving = save.status === "saving";

  return (
    <main className={styles.onboarding}>
      <h1 className={styles.title}>Before your Deck</h1>
      <p className={styles.intro}>
        Pick the Area, Sectors and Stages you want to see more of. All three
        below reorder your Deck — whatever you pick comes up sooner, but
        nothing is ever hidden because of it. Area defaults to Bay Area, this
        product&rsquo;s own brief. Excluding a Sector is a different setting:
        it lives in Settings, and it does remove it from your Deck for good.
        This screen never does that.
      </p>

      <form className={styles.form} onSubmit={handleSubmit}>
        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>Area</legend>
          <div className={styles.radioGroup}>
            {AREA_CHOICES.map((choice) => (
              <div key={choice.id} className={styles.radioOption}>
                <label className={styles.radioLabel}>
                  <input
                    type="radio"
                    name="area"
                    checked={area === choice.value}
                    onChange={() => setArea(choice.value)}
                    aria-describedby={`${choice.id}-description`}
                  />
                  {choice.label}
                </label>
                <p
                  className={styles.radioDescription}
                  id={`${choice.id}-description`}
                >
                  {choice.description}
                </p>
              </div>
            ))}
          </div>
        </fieldset>

        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>
            Sectors — reorders your Deck
          </legend>
          <div className={styles.checkboxGrid}>
            {SECTOR_VALUES.map((sector) => (
              <label key={sector} className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={sectors.has(sector)}
                  onChange={() => setSectors(toggled(sectors, sector))}
                />
                {SECTOR_LABELS[sector]}
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>Stages — reorders your Deck</legend>
          <div className={styles.checkboxGrid}>
            {STATED_STAGE_VALUES.map((stage) => (
              <label key={stage} className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={stages.has(stage)}
                  onChange={() => setStages(toggled(stages, stage))}
                />
                {STAGE_LABELS[stage]}
              </label>
            ))}
          </div>
        </fieldset>

        {save.status === "rejected" ? (
          <p className={styles.error} role="alert">
            {SAVE_ERROR_MESSAGE}
          </p>
        ) : null}

        <div className={styles.actions}>
          <button className={styles.submit} type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save and see my Deck"}
          </button>
          <button
            className={styles.skip}
            type="button"
            disabled={saving}
            onClick={handleSkip}
          >
            Skip for now
          </button>
        </div>
      </form>
    </main>
  );
}
