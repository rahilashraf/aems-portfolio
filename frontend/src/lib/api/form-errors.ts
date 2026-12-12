import { type FieldError } from "./errors";

/**
 * Field errors from a Problem Details response (`errors[].pointer` is a JSON pointer such as
 * `#/new_password`), split into those that belong to one of the form's fields and the rest.
 */
export function splitFieldErrors<TField extends string>(
  errors: readonly FieldError[],
  fields: readonly TField[],
): { byField: Partial<Record<TField, string>>; other: string[] } {
  const byField: Partial<Record<TField, string>> = {};
  const other: string[] = [];
  for (const error of errors) {
    const name = error.pointer?.replace(/^#?\//, "") as TField | undefined;
    if (name && (fields as readonly string[]).includes(name)) {
      // Keep every message the API gave for the field, in order.
      byField[name] = byField[name] ? `${byField[name]} ${error.detail}` : error.detail;
    } else {
      other.push(error.detail);
    }
  }
  return { byField, other };
}

/**
 * The backend replaces messages on sensitive fields (password, token…) with a fixed
 * "This value is invalid." (`SENSITIVE_FIELD_MESSAGE`, by design: no submitted value is echoed).
 * These fields have only one meaning for an error, so the forms say it in their own words.
 */
export const PASSWORD_FIELD_MESSAGES = {
  current_password: "The current password is incorrect.", // pragma: allowlist secret
  new_password:
    "This password can't be used. Choose a longer password that isn't a common password, isn't " +
    "only numbers and isn't similar to your name or email address.",
} as const;
