/**
 * The delimiter for a multi-line `$GITHUB_OUTPUT` value. The build prompt is multi-line, so this
 * path is the normal one rather than the exception.
 */
export const OUTPUT_DELIMITER = "CLOUD_FOREMAN_EOF";

/**
 * Step outputs in the form `$GITHUB_OUTPUT` accepts.
 *
 * A value holding the delimiter would let whatever produced it close the block early and write
 * outputs of its own — a Ticket title is attacker-adjacent text in a repo anyone may file an
 * issue on — so it is refused rather than escaped.
 */
export function formatOutputs(values: Record<string, string>): string {
  let text = "";
  for (const [key, value] of Object.entries(values)) {
    if (value.includes(OUTPUT_DELIMITER)) {
      throw new Error(
        `the "${key}" output contains the ${OUTPUT_DELIMITER} delimiter, so it cannot be written as a step output`,
      );
    }
    text += /[\r\n]/.test(value)
      ? `${key}<<${OUTPUT_DELIMITER}\n${value}\n${OUTPUT_DELIMITER}\n`
      : `${key}=${value}\n`;
  }
  return text;
}
