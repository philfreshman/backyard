import { Select } from "@base-ui/react/select";

interface FilterProps<Value extends string> {
	/** What it filters by, such as `result`. */
	label: string;
	options: readonly Value[];
	/** The option picked; `null` for all. */
	value: Value | null;
	onChange: (value: Value | null) => void;
}

/** A filter of the history: `all`, or one of its options. */
export function Filter<Value extends string>({
	label,
	options,
	value,
	onChange,
}: FilterProps<Value>) {
	const items = [
		{ value: null, label: "all" },
		...options.map((option) => ({ value: option, label: option })),
	];
	return (
		<Select.Root items={items} value={value} onValueChange={onChange}>
			<div className="filter">
				<Select.Label className="muted">{label}</Select.Label>
				<Select.Trigger className="filter-trigger">
					<Select.Value />
					<Select.Icon className="muted">▾</Select.Icon>
				</Select.Trigger>
			</div>
			<Select.Portal>
				<Select.Positioner sideOffset={4} alignItemWithTrigger={false}>
					<Select.Popup className="filter-popup">
						<Select.List>
							{items.map((item) => (
								<Select.Item
									key={item.label}
									value={item.value}
									className="filter-option"
								>
									<Select.ItemText>{item.label}</Select.ItemText>
								</Select.Item>
							))}
						</Select.List>
					</Select.Popup>
				</Select.Positioner>
			</Select.Portal>
		</Select.Root>
	);
}
