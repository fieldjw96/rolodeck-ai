import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { MultiSelect, type MultiSelectOption } from "./multi-select";

const OPTIONS: MultiSelectOption[] = [
  { value: "ai-ml", label: "AI / ML" },
  { value: "fintech", label: "Fintech" },
  { value: "security", label: "Security" },
];

/** The control is driven by its caller, so every test drives it through one: `selected` is the
 * caller's state, exactly as the Search tab holds it. */
function Harness({ initial = [] as string[] }) {
  const [selected, setSelected] = useState<string[]>(initial);

  return (
    <>
      <MultiSelect
        label="Sector"
        emptyLabel="Any Sector"
        options={OPTIONS}
        selected={selected}
        onToggle={(value, on) =>
          setSelected((current) =>
            on ? [...current, value] : current.filter((slug) => slug !== value),
          )
        }
      />
      <button type="button">After</button>
    </>
  );
}

const combobox = () => screen.getByRole("combobox", { name: /Sector/ });

afterEach(cleanup);

describe("the multi-select dropdown", () => {
  it("is a closed combobox naming its filter until it is opened", () => {
    render(<Harness />);

    expect(combobox()).toHaveAttribute("aria-expanded", "false");
    expect(combobox()).toHaveAccessibleName("Sector Any Sector");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("opens a multi-selectable listbox of every option on a click", () => {
    render(<Harness />);

    fireEvent.click(combobox());

    const list = screen.getByRole("listbox", { name: "Sector" });
    expect(list).toHaveAttribute("aria-multiselectable", "true");
    expect(combobox()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByRole("option")).toHaveLength(OPTIONS.length);
  });

  it("selects and unselects more than one option with the pointer", () => {
    render(<Harness />);

    fireEvent.click(combobox());
    fireEvent.click(screen.getByRole("option", { name: "Fintech" }));
    fireEvent.click(screen.getByRole("option", { name: "Security" }));

    expect(screen.getByRole("option", { name: "Fintech" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("option", { name: "Security" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(combobox()).toHaveAccessibleName("Sector Fintech +1");

    fireEvent.click(screen.getByRole("option", { name: "Fintech" }));

    expect(screen.getByRole("option", { name: "Fintech" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(combobox()).toHaveAccessibleName("Sector Security");
  });

  it("stays open through a selection, so a second option needs no second opening", () => {
    render(<Harness />);

    fireEvent.click(combobox());
    fireEvent.click(screen.getByRole("option", { name: "Fintech" }));

    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("closes again on a second click of the combobox", () => {
    render(<Harness />);

    fireEvent.click(combobox());
    fireEvent.click(combobox());

    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it.each([["Enter"], [" "], ["ArrowDown"]])(
    "opens on %s from the keyboard, with the first option active",
    (key) => {
      render(<Harness />);

      fireEvent.keyDown(combobox(), { key });

      expect(screen.getByRole("listbox")).toBeInTheDocument();
      expect(combobox()).toHaveAttribute(
        "aria-activedescendant",
        screen.getByRole("option", { name: "AI / ML" }).id,
      );
    },
  );

  it("opens on ArrowUp with the last option active", () => {
    render(<Harness />);

    fireEvent.keyDown(combobox(), { key: "ArrowUp" });

    expect(combobox()).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "Security" }).id,
    );
  });

  it("opens on the first option already selected, so arrowing starts from it", () => {
    render(<Harness initial={["fintech"]} />);

    fireEvent.keyDown(combobox(), { key: "ArrowDown" });

    expect(combobox()).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "Fintech" }).id,
    );
  });

  it("moves the active option with the arrows, Home and End", () => {
    render(<Harness />);

    fireEvent.keyDown(combobox(), { key: "ArrowDown" });
    fireEvent.keyDown(combobox(), { key: "ArrowDown" });

    expect(combobox()).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "Fintech" }).id,
    );

    fireEvent.keyDown(combobox(), { key: "End" });
    expect(combobox()).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "Security" }).id,
    );

    // Already at the end: the active option is clamped rather than wrapped, so holding the key
    // down does not cycle back to the top.
    fireEvent.keyDown(combobox(), { key: "ArrowDown" });
    expect(combobox()).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "Security" }).id,
    );

    fireEvent.keyDown(combobox(), { key: "ArrowUp" });
    expect(combobox()).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "Fintech" }).id,
    );

    fireEvent.keyDown(combobox(), { key: "Home" });
    expect(combobox()).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "AI / ML" }).id,
    );
  });

  it.each([["Enter"], [" "]])(
    "selects the active option with %s, and unselects it with the same key",
    (key) => {
      render(<Harness />);

      fireEvent.keyDown(combobox(), { key: "ArrowDown" });
      fireEvent.keyDown(combobox(), { key: "ArrowDown" });
      fireEvent.keyDown(combobox(), { key });

      expect(screen.getByRole("option", { name: "Fintech" })).toHaveAttribute(
        "aria-selected",
        "true",
      );

      fireEvent.keyDown(combobox(), { key });

      expect(screen.getByRole("option", { name: "Fintech" })).toHaveAttribute(
        "aria-selected",
        "false",
      );
    },
  );

  it("selects more than one option with the keyboard alone", () => {
    render(<Harness />);

    fireEvent.keyDown(combobox(), { key: "ArrowDown" });
    fireEvent.keyDown(combobox(), { key: "Enter" });
    fireEvent.keyDown(combobox(), { key: "ArrowDown" });
    fireEvent.keyDown(combobox(), { key: "Enter" });

    expect(combobox()).toHaveAccessibleName("Sector AI / ML +1");
  });

  it("closes on Escape and puts focus back on the combobox", () => {
    render(<Harness />);

    fireEvent.click(combobox());
    fireEvent.keyDown(combobox(), { key: "Escape" });

    expect(screen.queryByRole("listbox")).toBeNull();
    expect(combobox()).toHaveFocus();
  });

  it("closes on Tab without swallowing it, so focus moves on", () => {
    render(<Harness />);

    fireEvent.click(combobox());
    const tab = fireEvent.keyDown(combobox(), { key: "Tab" });

    expect(screen.queryByRole("listbox")).toBeNull();
    // `fireEvent` returns false when a handler called `preventDefault`, which would strand
    // focus on the combobox rather than letting the browser move it.
    expect(tab).toBe(true);
  });

  it("closes on a press anywhere else on the page", () => {
    render(<Harness />);

    fireEvent.click(combobox());
    fireEvent.mouseDown(screen.getByRole("button", { name: "After" }));

    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps the list open for a press inside it, so a selection is not a close", () => {
    render(<Harness />);

    fireEvent.click(combobox());
    fireEvent.mouseDown(screen.getByRole("option", { name: "Fintech" }));

    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("drops aria-activedescendant when it closes, rather than naming a gone option", () => {
    render(<Harness />);

    fireEvent.keyDown(combobox(), { key: "ArrowDown" });
    expect(combobox()).toHaveAttribute("aria-activedescendant");

    fireEvent.keyDown(combobox(), { key: "Escape" });
    expect(combobox()).not.toHaveAttribute("aria-activedescendant");
  });
});
