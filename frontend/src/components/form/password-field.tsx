"use client";

import { Eye, EyeOff } from "lucide-react";
import { type ComponentProps, useId, useState } from "react";
import { Controller, type Control, type FieldPath, type FieldValues } from "react-hook-form";

import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

interface PasswordFieldProps<TValues extends FieldValues> {
  control: Control<TValues>;
  name: FieldPath<TValues>;
  label: string;
  description?: string;
  autoComplete: "current-password" | "new-password";
  disabled?: boolean;
  inputProps?: Omit<ComponentProps<typeof Input>, "type" | "name" | "id" | "value">;
}

/**
 * Password input with a show/hide toggle (R1b). The toggle is a real button with a stable name
 * and `aria-pressed`, controls the input it belongs to, and never submits the form. The value is
 * only ever held by the form; it is not stored, logged or put in a URL.
 */
export function PasswordField<TValues extends FieldValues>({
  control,
  name,
  label,
  description,
  autoComplete,
  disabled,
  inputProps,
}: PasswordFieldProps<TValues>) {
  const id = useId();
  const descriptionId = `${id}-description`;
  const errorId = `${id}-error`;
  const [visible, setVisible] = useState(false);

  return (
    <Controller
      control={control}
      name={name}
      render={({ field, fieldState }) => {
        const invalid = fieldState.invalid;
        const describedBy =
          [description ? descriptionId : null, invalid ? errorId : null]
            .filter(Boolean)
            .join(" ") || undefined;
        return (
          <Field data-invalid={invalid || undefined}>
            <FieldLabel htmlFor={id}>{label}</FieldLabel>
            <div className="relative">
              <Input
                {...inputProps}
                {...field}
                id={id}
                type={visible ? "text" : "password"}
                value={(field.value as string | undefined) ?? ""}
                autoComplete={autoComplete}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={disabled}
                aria-invalid={invalid || undefined}
                aria-describedby={describedBy}
                className="pr-11"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute top-1/2 right-1 size-8 -translate-y-1/2"
                aria-label={`Show ${label.toLowerCase()}`}
                aria-pressed={visible}
                aria-controls={id}
                disabled={disabled}
                onClick={() => setVisible((value) => !value)}
              >
                {visible ? (
                  <EyeOff className="size-4" aria-hidden="true" />
                ) : (
                  <Eye className="size-4" aria-hidden="true" />
                )}
              </Button>
            </div>
            {description ? (
              <FieldDescription id={descriptionId}>{description}</FieldDescription>
            ) : null}
            {invalid ? <FieldError id={errorId} errors={[fieldState.error]} /> : null}
          </Field>
        );
      }}
    />
  );
}
