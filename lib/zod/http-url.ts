import { z } from "zod";

import { hasHostileCharacters } from "../ingest/plain-visible-text";

/**
 * A URL field a Source states — `profiles.website`, `profiles.links.*`, a founder's `linkedin`
 * or `twitter`, a job posting's `url`, and an Event's or a News item's own `url`. Restricted to
 * http(s) rather than any scheme `z.url()` would otherwise accept, so a scraped `javascript:`
 * or `data:` value is rejected here instead of surviving as a link — the reason
 * `profileInputSchema` already gave for `website` before Ticket #481.
 *
 * Rejected, naming the field, rather than text-sanitised: per the Ticket, a URL is never run
 * through `plainVisibleText`, because rewriting a link a Source itself states is not this
 * repo's to do. A URL carrying a zero-width, bidi, Unicode tag or other control character is
 * invisible-steganography the same way a hidden `<span>` in a description is, so it is refused
 * here the way a blank field already is — one rejection, shared by every URL field, rather than
 * each boundary growing its own copy of `hasHostileCharacters`.
 */
export const httpUrlSchema = z
  .url({ protocol: /^https?$/ })
  .refine((url) => !hasHostileCharacters(url), {
    message:
      "must not contain a zero-width, bidi, Unicode tag or control character",
  });
