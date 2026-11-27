export function stringValue(value: unknown, column: string): string {
	if (typeof value !== "string") throw new Error(`expected ${column} to be a string`);
	return value;
}

export function numberValue(value: unknown, column: string): number {
	if (typeof value === "number") return value;
	if (typeof value === "bigint") return Number(value);
	throw new Error(`expected ${column} to be a number`);
}

export function nullableNumberValue(value: unknown, column: string): number | null {
	return value === null ? null : numberValue(value, column);
}

export function nullableStringValue(value: unknown, column: string): string | null {
	if (value === null) return null;
	return stringValue(value, column);
}

export function booleanValue(value: unknown, column: string): boolean {
	const number = numberValue(value, column);
	if (number !== 0 && number !== 1) throw new Error(`expected ${column} to be 0 or 1`);
	return number === 1;
}
