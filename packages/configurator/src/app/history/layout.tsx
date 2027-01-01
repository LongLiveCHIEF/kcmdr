import { headers } from 'next/headers';
import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'History' };

export default function HistoryLayout({ children }: { children: React.ReactNode }) {
	// Reading the headers makes this a dynamic route, like the other pages.
	headers().get('x-configurator');
	return children;
}
