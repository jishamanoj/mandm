"use client";

import { ArrowDown, ArrowUp, ChevronDown, Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import {
  ATTRIBUTE_TYPES,
  ATTRIBUTE_TYPE_LABELS,
  MAX_ATTRIBUTES_PER_CATEGORY,
  attributeKeyFrom,
  type AttributeDefinition,
  type AttributeType,
} from "@/lib/category-attributes";
import { cn } from "@/lib/utils";
import { SelectField, TextAreaField, TextField } from "../ui/FormControls";

/** A definition being edited, with a stable row id and whether its key was typed by hand. */
export interface DraftAttribute extends AttributeDefinition {
  rowId: string;
  keyTouched: boolean;
  /** Saved before this edit: changing its key hides values stored under the old key. */
  saved: boolean;
}

export const toDrafts = (defs: readonly AttributeDefinition[]): DraftAttribute[] =>
  [...defs]
    .sort((a, b) => a.displayOrder - b.displayOrder)
    .map((d, i) => ({ ...d, options: [...d.options], rowId: `${d.key}-${i}`, keyTouched: true, saved: true }));

/** Back to definitions, numbered in the order shown. */
export const fromDrafts = (drafts: readonly DraftAttribute[]): AttributeDefinition[] =>
  drafts.map(({ rowId: _r, keyTouched: _k, saved: _s, ...d }, i) => {
    void [_r, _k, _s];
    return { ...d, label: d.label.trim(), key: d.key.trim(), displayOrder: (i + 1) * 10, options: d.options.map((o) => o.trim()).filter(Boolean) };
  });

const hasChoices = (t: AttributeType) => t === "select" || t === "multiselect";

interface AttributesEditorProps {
  value: DraftAttribute[];
  onChange: (next: DraftAttribute[]) => void;
  /** Definitions coming from parent categories (shown read-only). */
  inherited: readonly AttributeDefinition[];
  /** Where the inherited ones come from, e.g. "Others". */
  inheritedFrom?: string;
  errors?: string[];
}

export function AttributesEditor({ value, onChange, inherited, inheritedFrom, errors }: AttributesEditorProps) {
  const [open, setOpen] = useState<string | null>(null);
  const update = (rowId: string, patch: Partial<DraftAttribute>) => onChange(value.map((d) => (d.rowId === rowId ? { ...d, ...patch } : d)));
  const move = (i: number, dir: -1 | 1) => {
    const next = [...value];
    [next[i], next[i + dir]] = [next[i + dir], next[i]];
    onChange(next);
  };
  const add = () => {
    const rowId = `new-${Date.now()}`;
    onChange([
      ...value,
      { rowId, keyTouched: false, saved: false, key: "", label: "", type: "text", required: false, filterable: false, searchable: false, displayOrder: 0, options: [] },
    ]);
    setOpen(rowId);
  };
  const ownKeys = new Set(value.map((d) => d.key));

  return (
    <div className="space-y-3">
      {inherited.length > 0 && (
        <div className="rounded-xl bg-canvas px-4 py-3">
          <p className="text-xs font-semibold text-muted">
            Inherited{inheritedFrom ? ` from ${inheritedFrom}` : ""} — products here are asked for these too
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {inherited.map((d) => (
              <li
                key={d.key}
                className={cn("rounded-full border border-line bg-white px-2.5 py-1 text-xs", ownKeys.has(d.key) && "line-through opacity-60")}
                title={ownKeys.has(d.key) ? "Redefined below for this category" : `${ATTRIBUTE_TYPE_LABELS[d.type]}${d.required ? " · required" : ""}`}
              >
                {d.label}
                {d.required && <span className="text-accent"> *</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {value.length === 0 && <p className="text-sm text-muted">No attributes of its own yet.</p>}

      <ul className="space-y-2">
        {value.map((d, i) => (
          <AttributeRow
            key={d.rowId}
            draft={d}
            index={i}
            count={value.length}
            open={open === d.rowId}
            onToggle={() => setOpen(open === d.rowId ? null : d.rowId)}
            onChange={(patch) => update(d.rowId, patch)}
            onMove={(dir) => move(i, dir)}
            onRemove={() => onChange(value.filter((x) => x.rowId !== d.rowId))}
          />
        ))}
      </ul>

      {errors && errors.length > 0 && (
        <ul className="space-y-1" role="alert">
          {errors.map((e) => (
            <li key={e} className="field-error mt-0">
              {e}
            </li>
          ))}
        </ul>
      )}

      <button type="button" className="btn-outline btn-sm" onClick={add} disabled={value.length >= MAX_ATTRIBUTES_PER_CATEGORY}>
        <Plus size={15} aria-hidden /> Add attribute
      </button>
    </div>
  );
}

function AttributeRow({
  draft: d,
  index,
  count,
  open,
  onToggle,
  onChange,
  onMove,
  onRemove,
}: {
  draft: DraftAttribute;
  index: number;
  count: number;
  open: boolean;
  onToggle: () => void;
  onChange: (patch: Partial<DraftAttribute>) => void;
  onMove: (dir: -1 | 1) => void;
  onRemove: () => void;
}) {
  const panelId = useId();
  const flags = [d.required && "Required", d.filterable && "Filter", d.searchable && "Search"].filter(Boolean).join(" · ");
  return (
    <li className="rounded-xl border border-line bg-white">
      <div className="flex items-center gap-2 px-3 py-2">
        <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={panelId} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <ChevronDown size={15} className={cn("shrink-0 text-muted transition-transform", open && "rotate-180")} aria-hidden />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium">{d.label || "New attribute"}</span>
            <span className="block truncate text-xs text-muted">
              {d.key || "key"} · {ATTRIBUTE_TYPE_LABELS[d.type]}
              {flags && ` · ${flags}`}
            </span>
          </span>
        </button>
        <button type="button" className="icon-btn h-8 w-8 text-muted disabled:opacity-30" disabled={index === 0} onClick={() => onMove(-1)} aria-label={`Move ${d.label || "attribute"} up`}>
          <ArrowUp size={15} />
        </button>
        <button type="button" className="icon-btn h-8 w-8 text-muted disabled:opacity-30" disabled={index === count - 1} onClick={() => onMove(1)} aria-label={`Move ${d.label || "attribute"} down`}>
          <ArrowDown size={15} />
        </button>
        <button type="button" className="icon-btn h-8 w-8 text-muted hover:bg-danger-soft hover:text-danger" onClick={onRemove} aria-label={`Remove ${d.label || "attribute"}`}>
          <Trash2 size={15} />
        </button>
      </div>
      {open && (
        <div id={panelId} className="grid gap-4 border-t border-line px-3 py-4 sm:grid-cols-2">
          <TextField
            label="Label"
            required
            value={d.label}
            maxLength={60}
            data-autofocus
            onChange={(e) => onChange({ label: e.target.value, ...(!d.keyTouched && { key: attributeKeyFrom(e.target.value) }) })}
            placeholder="e.g. Warranty period"
          />
          <TextField
            label="Key"
            required
            value={d.key}
            maxLength={40}
            hint={d.saved ? "Changing it hides values saved under the old key." : "Used in filter links — lower-case, numbers, _"}
            onChange={(e) => onChange({ key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ""), keyTouched: true })}
          />
          <SelectField
            label="Field type"
            value={d.type}
            options={ATTRIBUTE_TYPES.map((t) => ({ value: t, label: ATTRIBUTE_TYPE_LABELS[t] }))}
            onChange={(e) => onChange({ type: e.target.value as AttributeType })}
          />
          <TextField label="Help text" value={d.helpText ?? ""} maxLength={200} onChange={(e) => onChange({ helpText: e.target.value })} placeholder="Shown under the field" />
          <fieldset className="sm:col-span-2">
            <legend className="field-label">Behaviour</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
              {(
                [
                  ["required", "Required to publish"],
                  ["filterable", "Storefront filter"],
                  ["searchable", "Searchable"],
                ] as const
              ).map(([flag, label]) => (
                <label key={flag} className="flex items-center gap-2">
                  <input type="checkbox" className="h-4 w-4 accent-accent" checked={d[flag]} onChange={(e) => onChange({ [flag]: e.target.checked })} />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          {hasChoices(d.type) && (
            <TextAreaField
              className="sm:col-span-2"
              label="Choices"
              required
              hint="One per line. Commas aren't allowed."
              rows={4}
              value={d.options.join("\n")}
              onChange={(e) => onChange({ options: e.target.value.split("\n").map((o) => o.replace(/,/g, "")) })}
            />
          )}
          {d.type === "number" && (
            <>
              <TextField label="Unit" value={d.unit ?? ""} maxLength={20} placeholder="e.g. months" onChange={(e) => onChange({ unit: e.target.value })} />
              <div className="grid grid-cols-2 gap-3">
                <TextField label="Min" type="number" value={d.min ?? ""} onChange={(e) => onChange({ min: e.target.value === "" ? null : Number(e.target.value) })} />
                <TextField label="Max" type="number" value={d.max ?? ""} onChange={(e) => onChange({ max: e.target.value === "" ? null : Number(e.target.value) })} />
              </div>
            </>
          )}
          {d.type === "text" && (
            <TextField
              label="Max length"
              type="number"
              min={1}
              max={2000}
              value={d.maxLength ?? ""}
              hint="Default 300. Over 300 shows a larger box."
              onChange={(e) => onChange({ maxLength: e.target.value === "" ? null : Math.max(1, Math.min(2000, Math.floor(Number(e.target.value)))) })}
            />
          )}
        </div>
      )}
    </li>
  );
}
