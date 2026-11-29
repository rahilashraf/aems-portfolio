import { z } from "zod";

/**
 * Zod probes for `Function("")` to compile faster parsers. The Content Security Policy forbids
 * eval, so the probe would be blocked and reported as a violation: use the interpreter instead.
 * Imported by the root providers and by the API schemas, before any schema parses.
 */
z.config({ jitless: true });
