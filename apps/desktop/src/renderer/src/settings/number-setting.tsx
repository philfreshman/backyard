import { NumberField } from "@base-ui/react/number-field";
import { useState } from "react";

interface NumberSettingProps {
	/** The id of its field, which its row's name labels. */
	id: string;
	/** The value core keeps. */
	value: number;
	/** The names of its − and + buttons, such as "fewer parallel jobs". */
	fewer: string;
	more: string;
	disabled: boolean;
	/** Sends a new value to core; answers whether core took it. */
	onChange: (value: number) => Promise<boolean>;
}

/**
 * A number setting, as − and + buttons around a field that takes a typed
 * value too. A value goes to core once it is set: when a button is let go,
 * or the field is left. It sets no limits of its own: core checks every
 * value, and the field shows core's value again when core refuses one.
 */
export function NumberSetting({
	id,
	value,
	fewer,
	more,
	disabled,
	onChange,
}: NumberSettingProps) {
	const [shown, setShown] = useState<number | null>(value);
	const [kept, setKept] = useState(value);
	if (kept !== value) {
		// Core's value changed: show it.
		setKept(value);
		setShown(value);
	}
	const commit = async (next: number | null) => {
		if (next === null || next === value) {
			setShown(value);
			return;
		}
		if (!(await onChange(next))) setShown(value);
	};
	return (
		<NumberField.Root
			id={id}
			value={shown}
			onValueChange={setShown}
			onValueCommitted={(next) => void commit(next)}
			disabled={disabled}
			format={{ useGrouping: false }}
		>
			<NumberField.Group className="number-setting">
				<NumberField.Decrement className="number-step" aria-label={fewer}>
					−
				</NumberField.Decrement>
				<NumberField.Input className="number-input" />
				<NumberField.Increment className="number-step" aria-label={more}>
					+
				</NumberField.Increment>
			</NumberField.Group>
		</NumberField.Root>
	);
}
