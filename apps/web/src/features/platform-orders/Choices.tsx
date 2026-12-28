/** Radio buttons in the look of the refund window. */
export function Choices<T extends string | number>({
  labelId,
  value,
  options,
  onChange,
  columns,
  disabled = false,
}: {
  labelId: string;
  value: T | null;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  columns: 2 | 3 | 4;
  disabled?: boolean;
}): JSX.Element {
  const grid = { 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-4' }[columns];
  return (
    <div role="radiogroup" aria-labelledby={labelId} className={`grid gap-2 ${grid}`}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={`inline-flex min-h-11 items-center justify-center rounded-lg border px-2 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-not-allowed disabled:opacity-60 ${
            value === o.value ? 'border-stone-900 bg-stone-900 text-white' : 'border-stone-300 bg-white text-stone-900 hover:bg-stone-50'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
