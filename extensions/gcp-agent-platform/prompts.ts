/**
 * Dialog helpers that show the active value of a setting while it is edited.
 */

import {
  ExtensionInputComponent,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

/**
 * Text prompt that starts with `current` as editable text. Returns the trimmed
 * input, or undefined when cancelled.
 *
 * Pi's `ctx.ui.input()` does not render its placeholder in the terminal, so the
 * TUI uses Pi's input component directly. RPC clients cannot show custom
 * components and receive the value as the placeholder.
 */
export async function promptText(
  ctx: ExtensionCommandContext,
  title: string,
  current: string | undefined,
  description?: string,
): Promise<string | undefined> {
  const value =
    ctx.mode === "tui"
      ? await ctx.ui.custom<string | undefined>(
          (tui, _theme, _keybindings, done) =>
            new ExtensionInputComponent(
              title,
              undefined,
              (input) => done(input),
              () => done(undefined),
              { tui, initialValue: current, description },
            ),
          { blocked: { kind: "question", message: title } },
        )
      : await ctx.ui.input(
          description ? `${title} (${description})` : title,
          current,
        );
  return value?.trim();
}

export type Choice<T> = { value: T; label: string };

/**
 * Select prompt that lists the current choice first and marks it, so Enter keeps
 * it. Returns undefined when cancelled.
 */
export async function promptChoice<T>(
  ctx: ExtensionCommandContext,
  title: string,
  choices: Choice<T>[],
  current: T | undefined,
): Promise<T | undefined> {
  const options = [
    ...choices
      .filter((choice) => choice.value === current)
      .map((choice) => ({ ...choice, label: `${choice.label} — current` })),
    ...choices.filter((choice) => choice.value !== current),
  ];
  const selected = await ctx.ui.select(
    title,
    options.map((option) => option.label),
  );
  return options.find((option) => option.label === selected)?.value;
}
