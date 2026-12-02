"use client";

import { useEffect, useState, type FormEvent } from "react";

import {
  SECTOR_LABELS,
  SECTOR_VALUES,
  STAGE_LABELS,
  STATED_STAGE_VALUES,
} from "../../../db/profile-input";
import { BAY_AREA, type Area } from "../../../lib/location/bay-area";
import { StateNotice } from "../../../lib/ui/state-notice";
import styles from "./settings.module.css";

type UserProfileBody = {
  sectors: string[];
  stages: string[];
  area: Area | null;
  excluded_sectors: string[];
};

type FormValues = {
  sectors: Set<string>;
  stages: Set<string>;
  /**
   * Which area radio is chosen: an `Area`, or null for "Not set". Not a string, because there
   * are exactly two answers the app can honour and a box to type a third one in was the bug —
   * "San Francisco" was stored and widened that User's Diary to the whole world. See
   * db/user-profile-input.ts and Ticket #375.
   */
  area: Area | null;
  excludedSectors: Set<string>;
};

type SaveState =
  | { status: "idle" }
  | { status: "saving" }
  | { status: "saved" }
  | { status: "rejected"; message: string };

type SettingsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; values: FormValues; save: SaveState };

/** Shown while the first `GET /api/user-profile` is in flight. */
export const LOADING_SETTINGS_MESSAGE = "Loading your preferences…";

/** Shown when the initial `GET /api/user-profile` fails. */
export const LOAD_ERROR_MESSAGE = "Couldn't load your preferences.";

/** Shown once `PUT /api/user-profile` succeeds. */
export const SAVED_MESSAGE = "Saved.";

const LOADING_SETTINGS_DETAIL = "Reading back what you last told the Deck.";
const LOAD_ERROR_DETAIL = "Check your connection, then reload the page.";

/**
 * The Area radios, in the order they are shown. Each carries the description the radio points
 * at with `aria-describedby`, so what the choice actually changes is read out with it rather
 * than left for the User to find out by swiping: the Deck and the Diary do different things
 * with `area`, and "Not set" is not the Diary showing nothing. Bay Area also leaves known
 * non-Bay-Area companies out of the Deck, not merely last in it. See `readDeckPage` in
 * `db/deck.ts`, `readDiary` in `db/events.ts`, docs/adr/0011 and docs/adr/0034.
 *
 * `value` is what `toBody` sends, so "Not set" is null here and nothing has to translate it.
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
      "Known non-Bay-Area companies are left out of your Deck; companies with no location still appear, after Bay Area ones. The Diary shows Bay Area Events.",
  },
  {
    id: "area-not-set",
    value: null,
    label: "Not set",
    description:
      "Your Deck is not filtered or ordered by place. The Diary still shows Bay Area Events.",
  },
];

function toBody(values: FormValues): UserProfileBody {
  return {
    sectors: [...values.sectors],
    stages: [...values.stages],
    // "Not set" is null, which is the whole of what it takes to send it now: there is no blank
    // string to fold away, because there is no box to type one into.
    area: values.area,
    excluded_sectors: [...values.excludedSectors],
  };
}

function toValues(body: UserProfileBody): FormValues {
  return {
    sectors: new Set(body.sectors),
    stages: new Set(body.stages),
    area: body.area,
    excludedSectors: new Set(body.excluded_sectors),
  };
}

async function fetchUserProfile(): Promise<UserProfileBody> {
  const response = await fetch("/api/user-profile");

  if (!response.ok) {
    throw new Error(`GET /api/user-profile failed with ${response.status}`);
  }

  return (await response.json()) as UserProfileBody;
}

type SaveResult =
  { ok: true; body: UserProfileBody } | { ok: false; message: string };

async function saveUserProfile(values: FormValues): Promise<SaveResult> {
  const response = await fetch("/api/user-profile", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(toBody(values)),
  });

  if (response.status === 422) {
    const rejection = (await response.json()) as {
      field: string;
      reason: string;
    };
    return { ok: false, message: `${rejection.field}: ${rejection.reason}` };
  }

  if (!response.ok) {
    throw new Error(`PUT /api/user-profile failed with ${response.status}`);
  }

  return { ok: true, body: (await response.json()) as UserProfileBody };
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
 * Lets the owner set the four things the ranking Ticket will read: `sectors`, `stages`,
 * `area` and `excluded_sectors`. Sectors and stages are chosen from the controlled lists —
 * `SECTOR_VALUES` and `STATED_STAGE_VALUES`, the same ones a Company Profile is ranked against —
 * rather than typed freely, per the Ticket. `not-stated` is not offered: it marks a Source's
 * silence, and is not a stage to prefer. See docs/adr/0015.
 *
 * A Sector checked as stated is unchecked as excluded, and the reverse, so the one rule the
 * server enforces (`db/user-profile-input.ts`) cannot even be expressed in the form.
 */
export function Settings() {
  const [state, setState] = useState<SettingsState>({ status: "loading" });

  useEffect(() => {
    fetchUserProfile()
      .then((body) =>
        setState({
          status: "ready",
          values: toValues(body),
          save: { status: "idle" },
        }),
      )
      .catch((error: unknown) => {
        console.error(error);
        setState({ status: "error", message: LOAD_ERROR_MESSAGE });
      });
  }, []);

  if (state.status === "loading") {
    return (
      <main className={styles.settings}>
        <StateNotice
          busy
          title={LOADING_SETTINGS_MESSAGE}
          body={LOADING_SETTINGS_DETAIL}
        />
      </main>
    );
  }

  if (state.status === "error") {
    return (
      <main className={styles.settings}>
        <StateNotice
          tone="danger"
          live="alert"
          title={state.message}
          body={LOAD_ERROR_DETAIL}
        />
      </main>
    );
  }

  const { values } = state;

  function setValues(next: FormValues) {
    setState({ status: "ready", values: next, save: { status: "idle" } });
  }

  function toggleSector(sector: string) {
    setValues({
      ...values,
      sectors: toggled(values.sectors, sector),
      excludedSectors: (() => {
        const next = new Set(values.excludedSectors);
        next.delete(sector);
        return next;
      })(),
    });
  }

  function toggleExcludedSector(sector: string) {
    setValues({
      ...values,
      excludedSectors: toggled(values.excludedSectors, sector),
      sectors: (() => {
        const next = new Set(values.sectors);
        next.delete(sector);
        return next;
      })(),
    });
  }

  function toggleStage(stage: string) {
    setValues({ ...values, stages: toggled(values.stages, stage) });
  }

  function setArea(area: Area | null) {
    setValues({ ...values, area });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    setState({ status: "ready", values, save: { status: "saving" } });

    saveUserProfile(values)
      .then((result) => {
        if (result.ok) {
          setState({
            status: "ready",
            values: toValues(result.body),
            save: { status: "saved" },
          });
        } else {
          setState({
            status: "ready",
            values,
            save: { status: "rejected", message: result.message },
          });
        }
      })
      .catch((error: unknown) => {
        console.error(error);
        setState({
          status: "ready",
          values,
          save: {
            status: "rejected",
            message: "Couldn't save your preferences.",
          },
        });
      });
  }

  return (
    <main className={styles.settings}>
      <h1 className={styles.title}>Settings</h1>
      <form className={styles.form} onSubmit={handleSubmit}>
        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>Sectors</legend>
          <div className={styles.checkboxGrid}>
            {SECTOR_VALUES.map((sector) => (
              <label key={sector} className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={values.sectors.has(sector)}
                  onChange={() => toggleSector(sector)}
                />
                {SECTOR_LABELS[sector]}
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>Excluded sectors</legend>
          <div className={styles.checkboxGrid}>
            {SECTOR_VALUES.map((sector) => (
              <label key={sector} className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={values.excludedSectors.has(sector)}
                  onChange={() => toggleExcludedSector(sector)}
                />
                {SECTOR_LABELS[sector]}
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>Stages</legend>
          <div className={styles.checkboxGrid}>
            {STATED_STAGE_VALUES.map((stage) => (
              <label key={stage} className={styles.checkboxLabel}>
                <input
                  type="checkbox"
                  checked={values.stages.has(stage)}
                  onChange={() => toggleStage(stage)}
                />
                {STAGE_LABELS[stage]}
              </label>
            ))}
          </div>
        </fieldset>

        {/* Two radios rather than a box, because there are two answers the app can honour and
            a third typed into a box was never one of them. "Not set" is an option in its own
            right — it is the answer a User who skipped the first-run screen already has stored,
            and it says what it does for both the Deck and the Diary, so neither choice is a
            guess about what stating an area will change. */}
        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>Area</legend>
          <div className={styles.radioGroup}>
            {AREA_CHOICES.map((choice) => (
              <div key={choice.id} className={styles.radioOption}>
                <label className={styles.radioLabel}>
                  <input
                    type="radio"
                    name="area"
                    checked={values.area === choice.value}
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

        {state.save.status === "rejected" ? (
          <p className={styles.error} role="alert">
            {state.save.message}
          </p>
        ) : null}

        {state.save.status === "saved" ? (
          <p className={styles.saved} role="status">
            {SAVED_MESSAGE}
          </p>
        ) : null}

        <button
          className={styles.submit}
          type="submit"
          disabled={state.save.status === "saving"}
        >
          {state.save.status === "saving" ? "Saving…" : "Save"}
        </button>
      </form>
    </main>
  );
}
