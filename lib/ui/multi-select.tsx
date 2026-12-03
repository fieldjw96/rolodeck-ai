"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import styles from "./multi-select.module.css";

/** One option in the list: the slug written to the URL, and the words shown for it. */
export type MultiSelectOption = {
  value: string;
  label: string;
};

type MultiSelectProps = {
  /** The filter's own name — "Sector", "Stage" — shown above the control and part of the
   * combobox's accessible name, so assistive tech announces which list is open. */
  label: string;
  options: readonly MultiSelectOption[];
  /** The slugs selected right now. The caller owns this: the control is uncontrolled in nothing
   * but which options are visible. */
  selected: readonly string[];
  /** Called with one option and whether it is now selected, so a caller can keep its own state
   * and its URL in step without diffing two arrays. */
  onToggle: (value: string, on: boolean) => void;
  /** What the closed control reads as while nothing is selected — "Any Sector" — rather than an
   * empty button that looks broken. */
  emptyLabel: string;
};

/**
 * The APG select-only combobox: a `combobox` button that opens a multi-selectable `listbox`.
 * Focus never leaves the button — which option is active travels in `aria-activedescendant`,
 * exactly as that pattern prescribes — so the keyboard contract is one element's `onKeyDown`
 * rather than a focus ring chased through the list.
 *
 * Deliberately not twelve checkboxes with a popup drawn over them: a `listbox` announces its own
 * multi-selectability and its options' selected state, which a `fieldset` of checkboxes can only
 * imply. Deliberately not a native `<select multiple>` either: that renders as an always-open
 * scrolling box no two browsers agree on the look of, which is the thing #444 is replacing.
 */
export function MultiSelect({
  label,
  options,
  selected,
  onToggle,
  emptyLabel,
}: MultiSelectProps) {
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const summaryId = `${baseId}-summary`;
  const listId = `${baseId}-list`;
  const optionId = (index: number) => `${baseId}-option-${index}`;

  const [open, setOpen] = useState(false);
  // Which option the keyboard is on while the list is open. Never -1 once open: `openAt` always
  // names one, so Enter always has something to toggle.
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapper = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  /** Closes the list on a pointer press anywhere else on the page — the one thing a control
   * like this cannot learn from its own events, since focus stays on the button throughout. */
  useEffect(() => {
    if (!open) {
      return;
    }

    function onDocumentMouseDown(event: globalThis.MouseEvent) {
      const target = event.target;

      if (
        target instanceof Node &&
        wrapper.current !== null &&
        wrapper.current.contains(target)
      ) {
        return;
      }

      setOpen(false);
    }

    document.addEventListener("mousedown", onDocumentMouseDown);

    return () => {
      document.removeEventListener("mousedown", onDocumentMouseDown);
    };
  }, [open]);

  /** Opens the list with the keyboard already somewhere sensible: the first selected option
   * where there is one, so arrowing starts from what the reader last picked. */
  function openAt(from: "first" | "last") {
    const firstSelected = options.findIndex((option) =>
      selected.includes(option.value),
    );

    setActiveIndex(
      firstSelected !== -1
        ? firstSelected
        : from === "first"
          ? 0
          : options.length - 1,
    );
    setOpen(true);
  }

  function close() {
    setOpen(false);
    button.current?.focus();
  }

  function toggleAt(index: number) {
    const option = options[index];

    if (option === undefined) {
      return;
    }

    onToggle(option.value, !selected.includes(option.value));
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (!open) {
      if (
        event.key === "Enter" ||
        event.key === " " ||
        event.key === "ArrowDown"
      ) {
        event.preventDefault();
        openAt("first");
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        openAt("last");
      }

      return;
    }

    switch (event.key) {
      case "Escape":
        event.preventDefault();
        // Stops here rather than bubbling: an Escape that closed this list is spent, so an
        // ancestor that also closes on Escape — a Dialog, say — does not close too.
        event.stopPropagation();
        close();
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        toggleAt(activeIndex);
        break;
      case "ArrowDown":
        event.preventDefault();
        setActiveIndex((index) => Math.min(index + 1, options.length - 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((index) => Math.max(index - 1, 0));
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        event.preventDefault();
        setActiveIndex(options.length - 1);
        break;
      case "Tab":
        // Not prevented: Tab moves on to the next control, and the list goes with it.
        setOpen(false);
        break;
      default:
        break;
    }
  }

  /** Pressing an option must not take focus off the button, which is where
   * `aria-activedescendant` is read from; the click itself still fires. */
  function onOptionMouseDown(event: MouseEvent<HTMLUListElement>) {
    event.preventDefault();
  }

  const selectedLabels = options
    .filter((option) => selected.includes(option.value))
    .map((option) => option.label);
  const first = selectedLabels[0];
  const summary =
    first === undefined
      ? emptyLabel
      : selectedLabels.length === 1
        ? first
        : `${first} +${selectedLabels.length - 1}`;

  return (
    <div className={styles.field} ref={wrapper}>
      <span id={labelId} className={styles.label}>
        {label}
      </span>
      <button
        ref={button}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        // The filter's name then what is picked, in that order, so the control announces as
        // "Sector Fintech +2" rather than as a bare summary with no subject. The second id is
        // the summary span rather than the button itself: a `combobox` has no name from its own
        // content, and a self-reference is dropped outright by the name computation.
        aria-labelledby={`${labelId} ${summaryId}`}
        // Only ever the id of an option actually rendered: naming one that is not there is
        // worse than naming none, which is what an empty `options` would otherwise do.
        aria-activedescendant={
          open && options[activeIndex] !== undefined
            ? optionId(activeIndex)
            : undefined
        }
        className={styles.control}
        data-selected={selectedLabels.length > 0 ? "" : undefined}
        onClick={() => (open ? setOpen(false) : openAt("first"))}
        onKeyDown={onKeyDown}
      >
        <span id={summaryId} className={styles.summary}>
          {summary}
        </span>
        <span aria-hidden="true" className={styles.chevron}>
          ▾
        </span>
      </button>

      {!open ? null : (
        <ul
          id={listId}
          role="listbox"
          aria-multiselectable="true"
          aria-labelledby={labelId}
          className={styles.list}
          onMouseDown={onOptionMouseDown}
        >
          {options.map((option, index) => {
            const isSelected = selected.includes(option.value);

            return (
              /* No `onKeyDown` of its own: the whole widget's keyboard contract is the combobox
                 button's, above, which is what `aria-activedescendant` exists for. An option
                 that handled keys itself would need focus, which this pattern deliberately
                 never gives it. */
              <li
                key={option.value}
                id={optionId(index)}
                role="option"
                aria-selected={isSelected}
                className={styles.option}
                data-active={index === activeIndex ? "" : undefined}
                onClick={() => {
                  setActiveIndex(index);
                  onToggle(option.value, !isSelected);
                }}
              >
                <span aria-hidden="true" className={styles.check}>
                  {isSelected ? "✓" : ""}
                </span>
                {option.label}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
