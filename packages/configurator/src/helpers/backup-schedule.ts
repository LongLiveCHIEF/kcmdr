export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** What the schedule form edits. Fields that don't apply to the frequency keep their defaults. */
export interface Schedule {
	frequency: 'off' | 'daily' | 'weekly' | 'custom';
	/** HH:MM */
	time: string;
	/** 0 is Sunday. */
	weekday: number;
	custom: string;
}

export const getSchedule = (expression: string | null): Schedule => {
	const schedule: Schedule = { frequency: 'off', time: '03:00', weekday: 1, custom: expression ?? '0 3 * * *' };
	if (expression == null) {
		return schedule;
	}
	const match = expression.match(/^(\d+) (\d+) \* \* (\*|\d)$/);
	if (match == null) {
		return { ...schedule, frequency: 'custom' };
	}
	const [, minute, hour, weekday] = match;
	return {
		...schedule,
		frequency: weekday === '*' ? 'daily' : 'weekly',
		time: `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`,
		weekday: weekday === '*' ? schedule.weekday : Number(weekday) % 7, // 7 is Sunday too
	};
};

/** Returns null when backups are off. The result of a custom schedule still has to be checked. */
export const toCronExpression = ({ frequency, time, weekday, custom }: Schedule): string | null => {
	const [hour, minute] = time.split(':').map(Number);
	switch (frequency) {
		case 'off':
			return null;
		case 'daily':
			return `${minute} ${hour} * * *`;
		case 'weekly':
			return `${minute} ${hour} * * ${weekday}`;
		case 'custom':
			return custom;
	}
};

export const describeSchedule = (expression: string | null) => {
	const { frequency, time, weekday, custom } = getSchedule(expression);
	switch (frequency) {
		case 'off':
			return 'Off';
		case 'daily':
			return `Every day at ${time}`;
		case 'weekly':
			return `Every ${WEEKDAYS[weekday]} at ${time}`;
		case 'custom':
			return `Custom: ${custom}`;
	}
};
