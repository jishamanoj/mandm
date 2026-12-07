"use client";

import { DEFAULT_TEXT_MAX, type AttributeDefinition, type AttributeValue, type AttributeValues } from "@/lib/category-attributes";
import { cn } from "@/lib/utils";
import { SelectField, TextAreaField, TextField } from "../ui/FormControls";

interface Props {
  definitions: readonly AttributeDefinition[];
  values: AttributeValues;
  onChange: (key: string, value: AttributeValue | null) => void;
  errors?: Record<string, string>;
}

/**
 * The product form's category-specific fields, one per attribute the chosen category defines
 * (its own and inherited), rendered by field type. The server re-checks every value.
 */
export function ProductAttributeFields({ definitions, values, onChange, errors = {} }: Props) {
  return (
    <>
      {definitions.map((def) => {
        const value = values[def.key];
        const common = { label: def.label, required: def.required, error: errors[def.key], hint: def.helpText ?? undefined };
        switch (def.type) {
          case "text": {
            const max = def.maxLength ?? DEFAULT_TEXT_MAX;
            const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
            return max > DEFAULT_TEXT_MAX ? (
              <TextAreaField
                key={def.key}
                {...common}
                className="sm:col-span-2"
                rows={4}
                maxLength={max}
                aside={`${text.length}/${max}`}
                value={text}
                onChange={(e) => onChange(def.key, e.target.value)}
              />
            ) : (
              <TextField key={def.key} {...common} maxLength={max} value={text} onChange={(e) => onChange(def.key, e.target.value)} />
            );
          }
          case "number":
            return (
              <TextField
                key={def.key}
                {...common}
                type="number"
                inputMode="decimal"
                min={def.min ?? undefined}
                max={def.max ?? undefined}
                aside={def.unit ?? undefined}
                value={typeof value === "number" || typeof value === "string" ? value : ""}
                onChange={(e) => onChange(def.key, e.target.value === "" ? null : Number(e.target.value))}
              />
            );
          case "select":
            return (
              <SelectField
                key={def.key}
                {...common}
                value={typeof value === "string" ? value : ""}
                options={[{ value: "", label: def.required ? "Choose…" : "Not specified" }, ...def.options.map((o) => ({ value: o, label: o }))]}
                onChange={(e) => onChange(def.key, e.target.value || null)}
              />
            );
          case "boolean":
            return (
              <SelectField
                key={def.key}
                {...common}
                value={value === true ? "true" : value === false ? "false" : ""}
                options={[
                  { value: "", label: "Not specified" },
                  { value: "true", label: "Yes" },
                  { value: "false", label: "No" },
                ]}
                onChange={(e) => onChange(def.key, e.target.value === "" ? null : e.target.value === "true")}
              />
            );
          case "date":
            return (
              <TextField key={def.key} {...common} type="date" value={typeof value === "string" ? value : ""} onChange={(e) => onChange(def.key, e.target.value || null)} />
            );
          case "multiselect": {
            const picked = Array.isArray(value) ? value : [];
            return (
              <fieldset key={def.key} className="min-w-0 sm:col-span-2" aria-describedby={errors[def.key] ? `attr-${def.key}-error` : undefined}>
                <legend className="field-label">
                  {def.label}
                  {def.required && (
                    <span className="text-accent" aria-hidden>
                      {" "}
                      *
                    </span>
                  )}
                </legend>
                <div className="flex flex-wrap gap-2">
                  {def.options.map((o) => {
                    const on = picked.includes(o);
                    return (
                      <button
                        key={o}
                        type="button"
                        aria-pressed={on}
                        onClick={() => onChange(def.key, on ? picked.filter((x) => x !== o) : def.options.filter((x) => x === o || picked.includes(x)))}
                        className={cn(
                          "rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors",
                          on ? "border-ink bg-ink text-white" : "border-line bg-white text-ink hover:border-ink",
                        )}
                      >
                        {o}
                      </button>
                    );
                  })}
                </div>
                {errors[def.key] ? (
                  <p id={`attr-${def.key}-error`} className="field-error" role="alert">
                    {errors[def.key]}
                  </p>
                ) : (
                  def.helpText && <p className="mt-1.5 text-xs text-muted">{def.helpText}</p>
                )}
              </fieldset>
            );
          }
        }
      })}
    </>
  );
}
